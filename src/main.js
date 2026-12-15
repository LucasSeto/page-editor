const PAGE_SIZES = {
  A4: { width: 794, height: 1123 },
  Letter: { width: 816, height: 1056 },
  Legal: { width: 816, height: 1344 },
  Tabloid: { width: 1056, height: 1632 },
  A3: { width: 1123, height: 1587 },
  A5: { width: 559, height: 794 },
};
const STORAGE_KEY = 'pixelpaper-document-v1';
const DEFAULT_ZOOM = 0.8;

let page = null;
const pagesContainer = document.querySelector('#pages-container');
const layerList = document.querySelector('#layer-list');
const saveStatus = document.querySelector('#save-status');
const toast = document.querySelector('#toast');

const savedDocument = loadDocument();
let pageSizeId = savedDocument.pageSizeId;
let PAGE_WIDTH = PAGE_SIZES[pageSizeId].width;
let PAGE_HEIGHT = PAGE_SIZES[pageSizeId].height;
let pages = savedDocument.pages;
let activePageId = savedDocument.activePageId;
let objects = pages.find((item) => item.id === activePageId).objects;
let selectedId = null;
let selectedIds = new Set();
let clipboardObject = null;
let zoom = DEFAULT_ZOOM;
let toastTimer;
let saveTimer;
let dragState = null;
let dragPreview = null;
let undoStack = [];
let redoStack = [];
let historyTimer = null;
let restoringHistory = false;

function getHistorySnapshot() {
  syncActivePage();
  return JSON.stringify({ pages, activePageId, pageSizeId, pageWidth: PAGE_WIDTH, pageHeight: PAGE_HEIGHT, selectedId });
}

undoStack.push(getHistorySnapshot());

function commitHistorySnapshot() {
  historyTimer = null;
  const snapshot = getHistorySnapshot();
  if (snapshot === undoStack.at(-1)) return;
  undoStack.push(snapshot);
  if (undoStack.length > 100) undoStack.shift();
  redoStack = [];
}

function restoreHistorySnapshot(snapshot) {
  const state = JSON.parse(snapshot);
  pages = state.pages;
  activePageId = state.activePageId;
  pageSizeId = state.pageSizeId;
  PAGE_WIDTH = state.pageWidth || PAGE_SIZES[pageSizeId].width;
  PAGE_HEIGHT = state.pageHeight || PAGE_SIZES[pageSizeId].height;
  objects = pages.find((item) => item.id === activePageId)?.objects || [];
  selectedId = objects.some((item) => item.id === state.selectedId) ? state.selectedId : null;
  const editor = document.querySelector('#prop-text');
  if (document.activeElement === editor) editor.value = selectedObject()?.text || '';
  document.querySelector('#paper-size').value = pageSizeId;
  render();
  restoringHistory = true;
  saveDocument();
  restoringHistory = false;
}

function undoDocument() {
  if (historyTimer) {
    clearTimeout(historyTimer);
    commitHistorySnapshot();
  }
  if (undoStack.length < 2) return;
  redoStack.push(undoStack.pop());
  restoreHistorySnapshot(undoStack.at(-1));
}

function redoDocument() {
  if (!redoStack.length) return;
  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }
  const snapshot = redoStack.pop();
  undoStack.push(snapshot);
  restoreHistorySnapshot(snapshot);
}

function createId() {
  return globalThis.crypto?.randomUUID?.() ?? `object-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function getObjectOpacity(object) {
  const opacity = Number(object.opacity ?? 100);
  return Number.isFinite(opacity) ? Math.max(0, Math.min(100, opacity)) : 100;
}

function getObjectTypeLabel(object) {
  return object.type === 'text' ? 'Text' : object.type === 'image' ? 'Image' : 'Shape';
}

function colorWithOpacity(color, opacity) {
  const match = /^#([0-9a-f]{6})$/i.exec(color || '');
  if (!match) return 'transparent';
  const channels = match[1].match(/.{2}/g).map((channel) => parseInt(channel, 16));
  return `rgba(${channels.join(', ')}, ${opacity / 100})`;
}

function renderMathContent(element, source) {
  // Only recognize the small set of inline tags the formatting toolbar writes.
  // Escape all other input before allowing those tags through.
  const safeSource = String(source).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/&lt;(\/?(?:b|i|u))&gt;/gi, '<$1>')
    .replace(/&lt;(left|center|right)&gt;/gi, '<div style="text-align:$1">')
    .replace(/&lt;\/(left|center|right)&gt;/gi, '</div>');
  element.innerHTML = safeSource;
  if (!window.renderMathInElement) return;
  window.renderMathInElement(element, {
    throwOnError: false,
    delimiters: [
      { left: '$$', right: '$$', display: true },
      { left: '\\[', right: '\\]', display: true },
      { left: '\\(', right: '\\)', display: false },
      { left: '$', right: '$', display: false },
    ],
  });
}

function pageSizeForDimensions(width, height) {
  return Object.entries(PAGE_SIZES).find(([, size]) => size.width === width && size.height === height)?.[0] || null;
}

function restoredPageSize(documentData) {
  return pageSizeForDimensions(documentData?.pageWidth, documentData?.pageHeight) ||
    (Object.hasOwn(PAGE_SIZES, documentData?.pageSizeId) ? documentData.pageSizeId : 'A4');
}

function isValidObject(item) {
  const hasValidBounds = item && typeof item.id === 'string' &&
    (item.type === 'text' || item.type === 'image' || item.type === 'shape') &&
    Number.isFinite(item.x) && Number.isFinite(item.y) &&
    Number.isFinite(item.width) && item.width >= 1 &&
    Number.isFinite(item.height) && item.height >= 1;
  return Boolean(hasValidBounds && (
    (item.type === 'text' && typeof item.text === 'string') ||
    (item.type === 'image' && typeof item.src === 'string' && item.src.startsWith('data:image/')) ||
    (item.type === 'shape' && /^#[0-9a-f]{6}$/i.test(item.fillColor || ''))
  ));
}

function normalizeObject(item) {
  const object = { ...item, opacity: getObjectOpacity(item) };
  if (object.type === 'shape' && object.shapeType === 'rounded') {
    const radius = Number(object.cornerRadius ?? 18);
    object.cornerRadius = Number.isFinite(radius) ? Math.max(0, radius) : 18;
  }
  if (object.type === 'text') {
    delete object.backgroundColor;
    delete object.fillOpacity;
    delete object.roundedCorners;
    delete object.cornerRadius;
  }
  return object;
}

function loadDocument() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) {
      const firstPage = createPage('Page 1');
      return { pages: [firstPage], activePageId: firstPage.id, pageSizeId: 'A4' };
    }
    const parsed = JSON.parse(saved);
    const normalizeObjects = (items) => (Array.isArray(items) ? items : [])
      .filter(isValidObject)
      .map(normalizeObject);
    const restoredPages = Array.isArray(parsed)
      ? [{ id: createId(), name: 'Page 1', objects: normalizeObjects(parsed) }]
      : Array.isArray(parsed?.pages)
        ? parsed.pages.filter((item) => item && typeof item === 'object').map((item, index) => ({
          id: typeof item.id === 'string' ? item.id : createId(),
          name: typeof item.name === 'string' ? item.name : `Page ${index + 1}`,
          objects: normalizeObjects(item.objects),
        }))
        : [];
    const validPages = restoredPages.length ? restoredPages : [createPage('Page 1')];
    const savedActivePageId = parsed?.activePageId;
    const activeId = validPages.some((item) => item.id === savedActivePageId)
      ? savedActivePageId
      : validPages[0].id;
    return { pages: validPages, activePageId: activeId, pageSizeId: restoredPageSize(parsed) };
  } catch (error) {
    console.error('Could not restore the saved document.', error);
    showToast('Could not load the saved document.');
    const firstPage = createPage('Page 1');
    return { pages: [firstPage], activePageId: firstPage.id, pageSizeId: 'A4' };
  }
}

function createPage(name) {
  return { id: createId(), name, objects: [] };
}

function parseProjectFile(project) {
  if (project?.format !== 'pixelpaper-project' || project.version !== 1) {
    throw new Error('Choose a Pixelpaper project JSON file.');
  }
  const pageSizeId = pageSizeForDimensions(project.pageWidth, project.pageHeight);
  if (!pageSizeForDimensions(project.pageWidth, project.pageHeight) ||
      !Array.isArray(project.pages) || project.pages.length === 0) {
    throw new Error('The project file has an unsupported page size or no pages.');
  }
  const importedPages = project.pages.map((item, index) => {
    if (!item || typeof item !== 'object' || !Array.isArray(item.objects) ||
        item.objects.some((object) => !isValidObject(object))) {
      throw new Error(`Page ${index + 1} contains invalid objects.`);
    }
    return {
      id: typeof item.id === 'string' ? item.id : createId(),
      name: typeof item.name === 'string' ? item.name : `Page ${index + 1}`,
      objects: item.objects.map(normalizeObject),
    };
  });
  const activePageId = importedPages.some((item) => item.id === project.activePageId)
    ? project.activePageId
    : importedPages[0].id;
  return { pages: importedPages, activePageId, pageSizeId };
}

function syncActivePage() {
  const activePage = pages.find((item) => item.id === activePageId);
  if (activePage) activePage.objects = objects;
}

function saveDocument() {
  syncActivePage();
  if (!restoringHistory) {
    clearTimeout(historyTimer);
    historyTimer = setTimeout(commitHistorySnapshot, 450);
  }
  saveStatus.textContent = 'Saving…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ pages, activePageId, pageSizeId, pageWidth: PAGE_WIDTH, pageHeight: PAGE_HEIGHT }));
      saveStatus.textContent = 'Saved locally';
    } catch (error) {
      console.error('Could not save the document to browser storage.', error);
      saveStatus.textContent = 'Save failed';
      showToast('Could not save. This document may be too large for browser storage.');
    }
  }, 180);
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3200);
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function selectedObject() {
  return objects.find((object) => object.id === selectedId) ?? null;
}

function updateObject(id, changes) {
  const object = objects.find((item) => item.id === id);
  if (!object) return;
  Object.assign(object, changes);
  render();
  saveDocument();
}

function addText() {
  const object = {
    id: createId(),
    type: 'text',
    name: 'Text',
    text: 'Your text here',
    x: 90,
    y: 100,
    width: 360,
    height: 100,
    fontFamily: 'Arial',
    fontSize: 32,
    color: '#242522',
    opacity: 100,
    bold: false,
    italic: false,
    underline: false,
    align: 'left',
  };
  objects.push(object);
  selectedId = object.id;
  render();
  saveDocument();
  document.querySelector('#prop-text').focus();
  document.querySelector('#prop-text').select();
}

function addShape(shapeType = 'rectangle') {
  const shapeNames = { rectangle: 'Rectangle', rounded: 'Rounded rectangle', triangle: 'Triangle', oval: 'Oval' };
  const object = {
    id: createId(),
    type: 'shape',
    name: shapeNames[shapeType] || shapeNames.rectangle,
    shapeType,
    ...(shapeType === 'rounded' ? { cornerRadius: 18 } : {}),
    fillColor: '#397b55',
    opacity: 100,
    x: 120,
    y: 130,
    width: 220,
    height: 140,
  };
  objects.push(object);
  selectedId = object.id;
  render();
  saveDocument();
}

function addImage(dataUrl, width, height, fileName) {
  const scale = Math.min(1, 420 / width, 420 / height);
  const object = {
    id: createId(),
    type: 'image',
    name: fileName.replace(/\.[^.]+$/, '') || 'Image',
    src: dataUrl,
    opacity: 100,
    x: 90,
    y: 100,
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
  objects.push(object);
  selectedId = object.id;
  render();
  saveDocument();
}

function renderPage() {
  pagesContainer.replaceChildren();
  pages.forEach((pageData, pageIndex) => {
    const holder = document.createElement('div');
    holder.className = 'page-holder';
    holder.style.width = `${PAGE_WIDTH * zoom}px`;
    holder.style.height = `${PAGE_HEIGHT * zoom}px`;
    const zoomLayer = document.createElement('div');
    zoomLayer.className = 'page-zoom';
    zoomLayer.style.width = `${PAGE_WIDTH}px`;
    zoomLayer.style.height = `${PAGE_HEIGHT}px`;
    zoomLayer.style.transform = `scale(${zoom})`;
    const canvas = document.createElement('div');
    canvas.className = `page${pageData.id === activePageId ? ' active-page' : ''}`;
    canvas.dataset.pageId = pageData.id;
    canvas.style.width = `${PAGE_WIDTH}px`;
    canvas.style.height = `${PAGE_HEIGHT}px`;
    canvas.setAttribute('aria-label', `${pageData.name}, editable page`);
    const title = document.createElement('div');
    title.className = 'page-canvas-title';
    title.textContent = pageData.name || `Page ${pageIndex + 1}`;
    const canvasInner = document.createElement('div');
    canvasInner.className = 'page-content';
    canvasInner.style.width = `${PAGE_WIDTH}px`;
    canvasInner.style.height = `${PAGE_HEIGHT}px`;
    pageData.objects.forEach((object) => {
    const element = document.createElement('div');
    element.className = `page-object ${object.type}-object`;
    element.dataset.id = object.id;
    element.setAttribute('role', 'button');
    element.setAttribute('aria-label', `${object.name || object.type} object`);
    element.tabIndex = -1;
    element.style.left = `${object.x}px`;
    element.style.top = `${object.y}px`;
    element.style.width = `${object.width}px`;
    element.style.height = `${object.height}px`;
    if (object.type === 'text') {
      const text = document.createElement('span');
      text.className = 'text-content';
      renderMathContent(text, object.text);
      text.style.fontFamily = object.fontFamily;
      text.style.fontSize = `${object.fontSize}px`;
      text.style.color = object.color;
      text.style.fontWeight = object.bold ? '700' : '400';
      text.style.fontStyle = object.italic ? 'italic' : 'normal';
      text.style.textDecoration = object.underline ? 'underline' : 'none';
      text.style.textAlign = object.align;
      text.style.opacity = String(getObjectOpacity(object) / 100);
      element.append(text);
    } else if (object.type === 'image') {
      const image = document.createElement('img');
      image.src = object.src;
      image.alt = object.name || 'Added image';
      image.style.opacity = String(getObjectOpacity(object) / 100);
      element.append(image);
    } else {
      element.style.backgroundColor = object.shapeType === 'triangle' ? 'transparent' : colorWithOpacity(object.fillColor, getObjectOpacity(object));
      if (object.shapeType === 'triangle') element.style.setProperty('--shape-fill', colorWithOpacity(object.fillColor, getObjectOpacity(object)));
      if (object.shapeType === 'rounded') element.style.borderRadius = `${Math.min(Math.max(0, Number(object.cornerRadius ?? 18)), object.width / 2, object.height / 2)}px`;
      if (object.shapeType === 'oval') element.style.borderRadius = '50%';
      if (object.shapeType === 'triangle') element.classList.add('triangle-shape');
    }
    if (selectedIds.has(object.id)) element.classList.add('selected');
    ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].forEach((direction) => {
      const handle = document.createElement('span');
      handle.className = `resize-handle resize-${direction}`;
      handle.dataset.direction = direction;
      handle.setAttribute('aria-label', `Resize ${direction}`);
      handle.title = `Resize ${direction}`;
      handle.addEventListener('pointerdown', startResize);
      element.append(handle);
    });
    element.addEventListener('pointerdown', startDrag);
    element.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!dragState?.moved) selectObject(object.id);
    });
    canvasInner.append(element);
    });
    canvas.append(canvasInner);
    zoomLayer.append(canvas);
    holder.append(title, zoomLayer);
    pagesContainer.append(holder);
    canvas.addEventListener('click', (event) => {
      if (canvas.dataset.marqueeMoved === 'true') {
        canvas.dataset.marqueeMoved = 'false';
        event.stopPropagation();
        return;
      }
      if (event.target !== canvasInner && event.target !== canvas) return;
      setActivePage(pageData.id);
    });
    canvasInner.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.target.closest('.page-object')) return;
      const rect = canvasInner.getBoundingClientRect(), startX = event.clientX, startY = event.clientY;
      const marquee = document.createElement('div');
      marquee.className = 'selection-marquee';
      canvasInner.append(marquee);
      const update = (moveEvent) => {
        const x1 = Math.min(startX, moveEvent.clientX), y1 = Math.min(startY, moveEvent.clientY);
        const x2 = Math.max(startX, moveEvent.clientX), y2 = Math.max(startY, moveEvent.clientY);
        Object.assign(marquee.style, { left: `${(x1 - rect.left) / zoom}px`, top: `${(y1 - rect.top) / zoom}px`, width: `${(x2 - x1) / zoom}px`, height: `${(y2 - y1) / zoom}px` });
        if (x2 - x1 + y2 - y1 < 4) return;
        canvas.dataset.marqueeMoved = 'true';
        const hits = pageData.objects.filter((item) => {
          const left = rect.left + item.x * zoom, top = rect.top + item.y * zoom;
          return left <= x2 && left + item.width * zoom >= x1 && top <= y2 && top + item.height * zoom >= y1;
        });
        selectedIds = new Set(hits.map((item) => item.id)); selectedId = hits.at(-1)?.id ?? null;
        document.querySelectorAll('.page-object').forEach((element) => element.classList.toggle('selected', selectedIds.has(element.dataset.id) && element.closest('.page')?.dataset.pageId === activePageId));
        renderLayers(); renderInspector();
      };
      const finish = () => { window.removeEventListener('pointermove', update); marquee.remove(); };
      window.addEventListener('pointermove', update); window.addEventListener('pointerup', finish, { once: true });
      event.preventDefault();
    });
  });
  page = pagesContainer.querySelector(`[data-page-id="${CSS.escape(activePageId)}"] .page-content`) || pagesContainer.querySelector('.page-content');
}

function setActivePage(id, clearSelection = true) {
  const activePage = pages.find((item) => item.id === id);
  if (!activePage) return;
  document.querySelectorAll('.page-object.selected').forEach((element) => element.classList.remove('selected'));
  activePageId = id;
  objects = activePage.objects;
  page = pagesContainer.querySelector(`[data-page-id="${CSS.escape(id)}"] .page-content`);
  if (clearSelection) { selectedId = null; selectedIds.clear(); }
  document.querySelectorAll('.page').forEach((item) => item.classList.toggle('active-page', item.dataset.pageId === id));
  renderLayers();
  renderInspector();
}

function renderLayers() {
  layerList.replaceChildren();
  document.querySelector('#layer-count').textContent = String(objects.length).padStart(2, '0');
  [...objects].reverse().forEach((object, reverseIndex) => {
    const row = document.createElement('div');
    row.className = 'layer-row';
    row.draggable = true;
    row.dataset.objectId = object.id;
    row.addEventListener('dragstart', (event) => {
      event.dataTransfer?.setData('text/plain', object.id);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      row.classList.add('layer-dragging');
    });
    row.addEventListener('dragend', () => {
      document.querySelectorAll('.layer-row').forEach((item) => item.classList.remove('layer-dragging', 'layer-drop-target'));
    });
    row.addEventListener('dragover', (event) => {
      event.preventDefault();
      event.dataTransfer && (event.dataTransfer.dropEffect = 'move');
      row.classList.add('layer-drop-target');
    });
    row.addEventListener('dragleave', (event) => {
      if (!row.contains(event.relatedTarget)) row.classList.remove('layer-drop-target');
    });
    row.addEventListener('drop', (event) => {
      event.preventDefault();
      const sourceId = event.dataTransfer?.getData('text/plain');
      const sourceIndex = objects.findIndex((item) => item.id === sourceId);
      const targetIndex = objects.findIndex((item) => item.id === object.id);
      if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return;
      const rowRect = row.getBoundingClientRect();
      const insertIndex = event.clientY < rowRect.top + rowRect.height / 2 ? targetIndex + 1 : targetIndex;
      const destination = Math.max(0, Math.min(objects.length - 1, insertIndex - (sourceIndex < insertIndex ? 1 : 0)));
      moveLayer(sourceId, destination);
    });
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `layer-item${object.id === selectedId ? ' active' : ''}`;
    button.setAttribute('aria-pressed', String(object.id === selectedId));
    const icon = document.createElement('span');
    icon.className = `layer-icon layer-${object.type}-icon`;
    icon.textContent = object.type === 'text' ? 'T' : object.type === 'image' ? '▧' : object.shapeType === 'triangle' ? '△' : object.shapeType === 'oval' ? '◯' : '■';
    const name = document.createElement('span');
    name.className = 'layer-name';
    name.textContent = object.name || getObjectTypeLabel(object);
    button.append(icon, name);
    button.addEventListener('click', () => selectObject(object.id));
    const grip = document.createElement('span');
    grip.className = 'layer-grip';
    grip.textContent = '⠿';
    grip.setAttribute('aria-hidden', 'true');
    row.append(button, grip);
    layerList.append(row);
  });
}

function moveLayer(id, destination) {
  const index = objects.findIndex((object) => object.id === id);
  if (index < 0 || destination < 0 || destination >= objects.length || index === destination) return;
  const [object] = objects.splice(index, 1);
  objects.splice(destination, 0, object);
  selectedId = id;
  render();
  saveDocument();
}

function renderPages() {
  document.querySelector('#remove-page').disabled = pages.length === 1;
  const list = document.querySelector('#page-list');
  list.replaceChildren();
  pages.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = `page-row${item.id === activePageId ? ' active' : ''}`;
    row.draggable = true;
    row.dataset.pageId = item.id;
    row.addEventListener('dragstart', (event) => {
      event.dataTransfer?.setData('text/plain', item.id);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      row.classList.add('page-row-dragging');
    });
    row.addEventListener('dragend', () => list.querySelectorAll('.page-row').forEach((entry) => entry.classList.remove('page-row-dragging', 'page-row-target')));
    row.addEventListener('dragover', (event) => { event.preventDefault(); row.classList.add('page-row-target'); });
    row.addEventListener('dragleave', (event) => { if (!row.contains(event.relatedTarget)) row.classList.remove('page-row-target'); });
    row.addEventListener('drop', (event) => {
      event.preventDefault();
      const sourceId = event.dataTransfer?.getData('text/plain');
      const source = pages.findIndex((entry) => entry.id === sourceId);
      const target = pages.findIndex((entry) => entry.id === item.id);
      if (source < 0 || target < 0 || source === target) return;
      const [moved] = pages.splice(source, 1);
      pages.splice(target, 0, moved);
      render();
      saveDocument();
    });
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'page-row-button';
    button.setAttribute('aria-current', item.id === activePageId ? 'page' : 'false');
    button.textContent = `${String(index + 1).padStart(2, '0')}  ${item.name || `Page ${index + 1}`}`;
    button.addEventListener('click', () => { setActivePage(item.id); render(); });
    const grip = document.createElement('span');
    grip.className = 'page-row-grip';
    grip.textContent = '⠿';
    grip.setAttribute('aria-hidden', 'true');
    row.append(button, grip);
    list.append(row);
  });
}

function setValue(selector, value) {
  const element = document.querySelector(selector);
  if (element && document.activeElement !== element) element.value = value;
}

function renderInspector() {
  const object = selectedObject();
  const empty = document.querySelector('#inspector-empty');
  const fields = document.querySelector('#inspector-fields');
  empty.hidden = Boolean(object);
  fields.hidden = !object;
  document.querySelector('#inspector-title').textContent = object
    ? object.name || `${getObjectTypeLabel(object)} object`
    : 'Nothing selected';
  document.querySelector('#text-properties').hidden = !object || object.type !== 'text';
  document.querySelector('#shape-properties').hidden = !object || object.type !== 'shape';
  document.querySelector('#rounded-properties').hidden = !object || object.type !== 'shape' || object.shapeType !== 'rounded';
  if (!object) return;

  setValue('#prop-x', object.x);
  setValue('#prop-y', object.y);
  setValue('#prop-width', object.width);
  setValue('#prop-height', object.height);
  const opacity = getObjectOpacity(object);
  setValue('#prop-opacity', opacity);
  document.querySelector('#opacity-value').textContent = `${opacity}%`;
  if (object.type === 'text') {
    setValue('#prop-text', object.text);
    setValue('#prop-font', object.fontFamily);
    setValue('#prop-font-size', object.fontSize);
    setValue('#prop-color', object.color);
    document.querySelector('#toggle-bold').classList.toggle('active', object.bold);
    document.querySelector('#toggle-italic').classList.toggle('active', object.italic);
    document.querySelector('#toggle-underline').classList.toggle('active', object.underline);
    document.querySelectorAll('.align-format').forEach((button) => {
      button.classList.toggle('active', button.dataset.align === object.align);
    });
  } else if (object.type === 'shape') {
    setValue('#prop-shape-color', object.fillColor);
    if (object.shapeType === 'rounded') {
      const radiusField = document.querySelector('#prop-corner-radius');
      radiusField.max = String(Math.floor(Math.min(object.width, object.height) / 2));
      setValue('#prop-corner-radius', object.cornerRadius ?? 18);
    }
  }
}

function render() {
  if (selectedId && !selectedIds.size) selectedIds = new Set([selectedId]);
  renderPage();
  renderPages();
  renderLayers();
  renderInspector();
}

function selectObject(id) {
  selectedId = id;
  selectedIds = new Set(id ? [id] : []);
  const editor = document.querySelector('#prop-text');
  const object = selectedObject();
  if (object?.type === 'text') editor.value = object.text;
  else if (document.activeElement === editor) editor.value = '';
  document.querySelectorAll('.page-object').forEach((element) => {
    const owningPage = element.closest('.page');
    element.classList.toggle('selected', selectedIds.has(element.dataset.id) && owningPage?.dataset.pageId === activePageId);
  });
  renderLayers();
  renderInspector();
}

function addPage() {
  syncActivePage();
  let pageNumber = 1;
  while (pages.some((item) => item.name === `Page ${pageNumber}`)) pageNumber += 1;
  const item = createPage(`Page ${pageNumber}`);
  pages.push(item);
  activePageId = item.id;
  objects = item.objects;
  selectedId = null;
  render();
  saveDocument();
}

function removePage() {
  if (pages.length <= 1) return;
  const currentPage = pages.find((item) => item.id === activePageId);
  if (currentPage?.objects.length && !window.confirm(`Remove ${currentPage.name} and its ${currentPage.objects.length} object(s)?`)) return;
  const currentIndex = pages.findIndex((item) => item.id === activePageId);
  pages = pages.filter((item) => item.id !== activePageId);
  const nextPage = pages[Math.min(currentIndex, pages.length - 1)];
  activePageId = nextPage.id;
  objects = nextPage.objects;
  selectedId = null;
  render();
  saveDocument();
}

function copySelected() {
  const object = selectedObject();
  if (!object) return;
  clipboardObject = { ...object };
  showToast('Object copied. Paste it with Ctrl+V or Cmd+V.');
}

function pasteObject() {
  if (!clipboardObject) return;
  const object = {
    ...clipboardObject,
    id: createId(),
    name: `${clipboardObject.name || getObjectTypeLabel(clipboardObject)} copy`,
    x: Math.max(0, Math.min(PAGE_WIDTH - clipboardObject.width, clipboardObject.x + 16)),
    y: Math.max(0, Math.min(PAGE_HEIGHT - clipboardObject.height, clipboardObject.y + 16)),
  };
  objects.push(object);
  selectedId = object.id;
  render();
  saveDocument();
}

function startDrag(event) {
  if (event.button !== 0) return;
  if (event.target.closest('.resize-handle')) return;
  event.preventDefault();
  const element = event.currentTarget;
  const id = element.dataset.id;
  const canvas = element.closest('.page');
  const sourcePage = pages.find((item) => item.id === canvas?.dataset.pageId);
  if (!sourcePage) return;
  setActivePage(sourcePage.id, false);
  const object = objects.find((item) => item.id === id);
  if (!object) return;
  selectObject(id);
  const bounds = element.getBoundingClientRect();
  dragPreview = element.cloneNode(true);
  dragPreview.classList.remove('selected');
  dragPreview.classList.add('drag-preview');
  Object.assign(dragPreview.style, {
    position: 'fixed',
    zIndex: '10000',
    left: `${bounds.left}px`,
    top: `${bounds.top}px`,
    width: `${object.width}px`,
    height: `${object.height}px`,
    transform: `scale(${zoom})`,
    transformOrigin: 'top left',
    pointerEvents: 'none',
  });
  document.body.append(dragPreview);
  element.classList.add('drag-source');
  dragState = {
    mode: 'move',
    id,
    startClientX: event.clientX,
    startClientY: event.clientY,
    startX: object.x,
    startY: object.y,
    sourcePageId: sourcePage.id,
    grabX: (event.clientX - bounds.left) / zoom,
    grabY: (event.clientY - bounds.top) / zoom,
    dropPageId: sourcePage.id,
    moved: false,
  };
  element.setPointerCapture?.(event.pointerId);
  window.addEventListener('pointermove', moveObject);
  window.addEventListener('pointerup', endDrag, { once: true });
}

function startResize(event) {
  event.preventDefault();
  event.stopPropagation();
  const element = event.currentTarget.parentElement;
  const id = element.dataset.id;
  const canvas = element.closest('.page');
  const sourcePage = pages.find((item) => item.id === canvas?.dataset.pageId);
  if (!sourcePage) return;
  setActivePage(sourcePage.id, false);
  const object = objects.find((item) => item.id === id);
  if (!object) return;
  selectObject(id);
  dragState = {
    mode: 'resize',
    id,
    direction: event.currentTarget.dataset.direction,
    startClientX: event.clientX,
    startClientY: event.clientY,
    startX: object.x,
    startY: object.y,
    startWidth: object.width,
    startHeight: object.height,
    moved: false,
  };
  event.currentTarget.setPointerCapture?.(event.pointerId);
  window.addEventListener('pointermove', moveObject);
  window.addEventListener('pointerup', endDrag, { once: true });
}

function pageAtPoint(clientX, clientY) {
  return [...document.querySelectorAll('.page')].find((canvas) => {
    const rect = canvas.getBoundingClientRect();
    return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
  }) || null;
}

function moveObject(event) {
  if (!dragState) return;
  const dx = Math.round((event.clientX - dragState.startClientX) / zoom);
  const dy = Math.round((event.clientY - dragState.startClientY) / zoom);
  const object = objects.find((item) => item.id === dragState.id);
  if (!object) return;
  if (dragState.mode === 'move') {
    const dropTarget = pageAtPoint(event.clientX, event.clientY);
    dragState.dropPageId = dropTarget?.dataset.pageId || null;
    if (dragPreview) {
      dragPreview.style.left = `${event.clientX - dragState.grabX * zoom}px`;
      dragPreview.style.top = `${event.clientY - dragState.grabY * zoom}px`;
    }
    document.querySelectorAll('.page').forEach((item) => {
      item.classList.toggle('drop-target', item.dataset.pageId === dragState.dropPageId && item.dataset.pageId !== dragState.sourcePageId);
    });
    dragState.moved ||= Math.abs(dx) > 0 || Math.abs(dy) > 0;
    return;
  }
  if (dragState.mode === 'resize') {
    const direction = dragState.direction;
    let nextX = dragState.startX;
    let nextY = dragState.startY;
    let nextWidth = dragState.startWidth;
    let nextHeight = dragState.startHeight;
    if (direction.includes('e')) nextWidth = Math.max(8, dragState.startWidth + dx);
    if (direction.includes('s')) nextHeight = Math.max(8, dragState.startHeight + dy);
    if (direction.includes('w')) {
      nextWidth = Math.max(8, dragState.startWidth - dx);
      nextX = Math.max(0, dragState.startX + dragState.startWidth - nextWidth);
      nextWidth = dragState.startX + dragState.startWidth - nextX;
    }
    if (direction.includes('n')) {
      nextHeight = Math.max(8, dragState.startHeight - dy);
      nextY = Math.max(0, dragState.startY + dragState.startHeight - nextHeight);
      nextHeight = dragState.startY + dragState.startHeight - nextY;
    }
    nextWidth = Math.round(nextWidth);
    nextHeight = Math.round(nextHeight);
    if (nextX !== object.x || nextY !== object.y || nextWidth !== object.width || nextHeight !== object.height) {
      dragState.moved = true;
    }
    Object.assign(object, { x: nextX, y: nextY, width: nextWidth, height: nextHeight });
  } else {
    const nextX = Math.max(0, Math.round(dragState.startX + dx));
    const nextY = Math.max(0, Math.round(dragState.startY + dy));
    if (nextX !== dragState.startX || nextY !== dragState.startY) dragState.moved = true;
    object.x = nextX;
    object.y = nextY;
  }
  const element = page.querySelector(`[data-id="${CSS.escape(object.id)}"]`);
  if (element) {
    element.style.left = `${object.x}px`;
    element.style.top = `${object.y}px`;
    element.style.width = `${object.width}px`;
    element.style.height = `${object.height}px`;
  }
  renderInspector();
}

function endDrag(event) {
  if (!dragState) return;
  const completedGesture = dragState;
  const dropTarget = pageAtPoint(event.clientX, event.clientY);
  const dropPageId = dropTarget?.dataset.pageId || null;
  const didMove = completedGesture.moved;
  dragState = null;
  window.removeEventListener('pointermove', moveObject);
  dragPreview?.remove();
  dragPreview = null;
  document.querySelectorAll('.drag-source').forEach((item) => item.classList.remove('drag-source'));
  document.querySelectorAll('.page').forEach((item) => item.classList.remove('drop-target'));
  if (completedGesture.mode === 'move' && dropPageId) {
    const source = pages.find((item) => item.id === completedGesture.sourcePageId);
    const destination = pages.find((item) => item.id === dropPageId);
    const object = source?.objects.find((item) => item.id === completedGesture.id);
    if (object && destination && source !== destination) {
      const rect = dropTarget.querySelector('.page-content').getBoundingClientRect();
      object.x = Math.max(0, Math.min(PAGE_WIDTH - object.width, Math.round((event.clientX - rect.left) / zoom - completedGesture.grabX)));
      object.y = Math.max(0, Math.min(PAGE_HEIGHT - object.height, Math.round((event.clientY - rect.top) / zoom - completedGesture.grabY)));
      source.objects = source.objects.filter((item) => item.id !== object.id);
      destination.objects.push(object);
      activePageId = destination.id;
      objects = destination.objects;
      selectedId = object.id;
      render();
      saveDocument();
      return;
    }
    if (object && source === destination) {
      const dx = Math.round((event.clientX - completedGesture.startClientX) / zoom);
      const dy = Math.round((event.clientY - completedGesture.startClientY) / zoom);
      object.x = Math.max(0, Math.min(PAGE_WIDTH - object.width, completedGesture.startX + dx));
      object.y = Math.max(0, Math.min(PAGE_HEIGHT - object.height, completedGesture.startY + dy));
    }
    if (!didMove && source) {
      activePageId = source.id;
      objects = source.objects;
      selectedId = completedGesture.id;
    }
    if (source) {
      activePageId = source.id;
      objects = source.objects;
      render();
      if (didMove) saveDocument();
    }
    return;
  }
  if (didMove) {
    renderLayers();
    saveDocument();
  }
}

function setZoom(nextZoom) {
  zoom = Math.max(0.35, Math.min(1, nextZoom));
  document.querySelectorAll('.page-holder').forEach((holder) => {
    holder.style.width = `${PAGE_WIDTH * zoom}px`;
    holder.style.height = `${PAGE_HEIGHT * zoom}px`;
  });
  document.querySelectorAll('.page-zoom').forEach((pageLayer) => {
    pageLayer.style.transform = `scale(${zoom})`;
  });
  document.querySelector('#zoom-label').textContent = `${Math.round(zoom * 100)}%`;
}

function setPaperSize(sizeId) {
  const size = PAGE_SIZES[sizeId];
  if (!size || sizeId === pageSizeId) return;
  pageSizeId = sizeId;
  PAGE_WIDTH = size.width;
  PAGE_HEIGHT = size.height;
  pages.forEach((item) => item.objects.forEach((object) => {
    object.x = Math.max(0, Math.min(Math.max(0, PAGE_WIDTH - object.width), object.x));
    object.y = Math.max(0, Math.min(Math.max(0, PAGE_HEIGHT - object.height), object.y));
  }));
  objects = pages.find((item) => item.id === activePageId).objects;
  render();
  setZoom(zoom);
  saveDocument();
}

function bindNumberField(selector, key, min = 0) {
  document.querySelector(selector).addEventListener('change', (event) => {
    const object = selectedObject();
    const value = Number(event.currentTarget.value);
    if (!object || !Number.isFinite(value)) return;
    updateObject(object.id, { [key]: Math.max(min, Math.round(value)) });
  });
}

function moveSelected(dx, dy) {
  const selected = objects.filter((object) => selectedIds.has(object.id));
  if (!selected.length) return;
  const offsetX = Math.max(-Math.min(...selected.map((object) => object.x)), Math.min(dx, PAGE_WIDTH - Math.max(...selected.map((object) => object.x + object.width))));
  const offsetY = Math.max(-Math.min(...selected.map((object) => object.y)), Math.min(dy, PAGE_HEIGHT - Math.max(...selected.map((object) => object.y + object.height))));
  selected.forEach((object) => { object.x += offsetX; object.y += offsetY; });
  render(); saveDocument();
}

function deleteSelected() {
  if (!selectedIds.size) return;
  objects = objects.filter((object) => !selectedIds.has(object.id));
  pages.find((item) => item.id === activePageId).objects = objects;
  selectedId = null;
  selectedIds.clear();
  render();
  saveDocument();
}

async function exportPdf() {
  const button = document.querySelector('#export-pdf');
  button.disabled = true;
  button.innerHTML = '<span class="export-spinner" aria-hidden="true"></span> Preparing PDF';
  try {
    const PdfDocument = window.jspdf?.jsPDF;
    if (!PdfDocument) {
      showToast('PDF export needs an internet connection to load the PDF library.');
      return;
    }
    const doc = new PdfDocument({
      orientation: 'portrait',
      unit: 'pt',
      format: [PAGE_WIDTH * 0.75, PAGE_HEIGHT * 0.75],
      compress: true,
    });
    if (!window.html2canvas) throw new Error('PDF export needs the rendering library. Check your internet connection and try again.');
    await document.fonts?.ready;
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
      if (pageIndex > 0) doc.addPage([PAGE_WIDTH * 0.75, PAGE_HEIGHT * 0.75]);
      const pageElement = pagesContainer.querySelectorAll('.page')[pageIndex];
      if (!pageElement) throw new Error('Could not prepare a page for PDF export.');
      const pageCanvas = await window.html2canvas(pageElement, {
        backgroundColor: '#ffffff',
        scale: 2,
        width: PAGE_WIDTH,
        height: PAGE_HEIGHT,
        logging: false,
        onclone: (clonedDocument) => {
          clonedDocument.querySelectorAll('.page-zoom').forEach((layer) => { layer.style.transform = 'none'; });
          clonedDocument.querySelectorAll('.page').forEach((pageClone) => {
            pageClone.classList.remove('active-page', 'drop-target');
            pageClone.querySelectorAll('.page-object').forEach((objectClone) => objectClone.classList.remove('selected', 'drag-source'));
          });
          // html2canvas can paint KaTeX's clipped accessibility MathML over its visible HTML formula.
          clonedDocument.querySelectorAll('.katex-mathml').forEach((mathml) => mathml.remove());
          clonedDocument.querySelectorAll('.resize-handle, .selection-marquee').forEach((item) => item.remove());
        },
      });
      doc.addImage(pageCanvas.toDataURL('image/png'), 'PNG', 0, 0, PAGE_WIDTH * 0.75, PAGE_HEIGHT * 0.75);
    }
    syncActivePage();
    const project = {
      format: 'pixelpaper-project',
      version: 1,
      pageWidth: PAGE_WIDTH,
      pageHeight: PAGE_HEIGHT,
      activePageId,
      pages,
    };
    downloadBlob(doc.output('blob'), 'pixelpaper-document.pdf');
    downloadBlob(
      new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' }),
      'pixelpaper-project.json',
    );
    showToast('Your PDF and editable project file are ready to download.');
  } catch (error) {
    console.error('Could not export the page as a PDF.', error);
    showToast('PDF export failed. Please check the document and try again.');
  } finally {
    button.disabled = false;
    button.innerHTML = '<span aria-hidden="true">↓</span> Download PDF + project';
  }
}

document.querySelector('#add-text').addEventListener('click', addText);
const shapeButton = document.querySelector('#add-shape');
const shapeMenu = document.querySelector('#shape-menu');
shapeButton.addEventListener('click', () => {
  const open = shapeMenu.hidden;
  shapeMenu.hidden = !open;
  shapeButton.setAttribute('aria-expanded', String(open));
});
shapeMenu.querySelectorAll('[data-shape]').forEach((button) => {
  button.addEventListener('click', () => {
    addShape(button.dataset.shape);
    shapeMenu.hidden = true;
    shapeButton.setAttribute('aria-expanded', 'false');
  });
});
document.addEventListener('pointerdown', (event) => {
  if (!event.target.closest('.shape-tool-wrap')) {
    shapeMenu.hidden = true;
    shapeButton.setAttribute('aria-expanded', 'false');
  }
});
document.addEventListener('pointerdown', (event) => {
  if (event.target.closest('.page-object, .layer-item, .inspector-fields, .shape-tool-wrap, button, input, textarea, select, label')) return;
  if (selectedId === null) return;
  selectedId = null;
  selectedIds.clear();
  document.querySelectorAll('.page-object.selected').forEach((element) => element.classList.remove('selected'));
  renderLayers();
  renderInspector();
});
document.querySelector('#add-image').addEventListener('click', () => document.querySelector('#image-file').click());
document.querySelector('#open-project').addEventListener('click', () => document.querySelector('#project-file').click());
document.querySelector('#stitch-project').addEventListener('click', () => document.querySelector('#stitch-file').click());
document.querySelector('#stitch-file').addEventListener('change', (event) => {
  const file = event.currentTarget.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onerror = () => showToast('Could not read that project file.');
  reader.onload = () => {
    try {
      syncActivePage();
      const imported = parseProjectFile(JSON.parse(String(reader.result)));
      const scaleX = PAGE_WIDTH / PAGE_SIZES[imported.pageSizeId].width;
      const scaleY = PAGE_HEIGHT / PAGE_SIZES[imported.pageSizeId].height;
      const usedNames = new Set(pages.map((item) => item.name));
      const stitched = imported.pages.map((item) => {
        let name = item.name;
        if (usedNames.has(name)) {
          let suffix = 2;
          while (usedNames.has(`${name} (${suffix})`)) suffix += 1;
          name = `${name} (${suffix})`;
        }
        usedNames.add(name);
        return {
          ...item,
          id: createId(),
          name,
          objects: item.objects.map((object) => ({
            ...object,
            id: createId(),
            x: object.x * scaleX,
            y: object.y * scaleY,
            width: object.width * scaleX,
            height: object.height * scaleY,
            ...(object.type === 'text' ? { fontSize: object.fontSize * Math.min(scaleX, scaleY) } : {}),
          })),
        };
      });
      pages.push(...stitched);
      render();
      saveDocument();
      showToast(`${stitched.length} page${stitched.length === 1 ? '' : 's'} added to this project.`);
    } catch (error) {
      console.error('Could not stitch the project file.', error);
      showToast(error instanceof Error ? error.message : 'Could not add that project file.');
    }
  };
  reader.readAsText(file);
  event.currentTarget.value = '';
});
document.querySelector('#project-file').addEventListener('change', (event) => {
  const file = event.currentTarget.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onerror = () => showToast('Could not read that project file.');
  reader.onload = () => {
    try {
      const imported = parseProjectFile(JSON.parse(String(reader.result)));
      const hasCurrentContent = pages.some((item) => item.objects.length > 0);
      if (hasCurrentContent && !window.confirm('Opening this project will replace the current document. Continue?')) return;
      pages = imported.pages;
      activePageId = imported.activePageId;
      pageSizeId = imported.pageSizeId;
      PAGE_WIDTH = PAGE_SIZES[pageSizeId].width;
      PAGE_HEIGHT = PAGE_SIZES[pageSizeId].height;
      document.querySelector('#paper-size').value = pageSizeId;
      objects = pages.find((item) => item.id === activePageId).objects;
      selectedId = null;
      clipboardObject = null;
      render();
      saveDocument();
      showToast('Project opened. You can continue editing.');
    } catch (error) {
      console.error('Could not open the project file.', error);
      showToast(error instanceof Error ? error.message : 'Could not open that project file.');
    }
  };
  reader.readAsText(file);
  event.currentTarget.value = '';
});
document.querySelector('#image-file').addEventListener('change', (event) => {
  const file = event.currentTarget.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onerror = () => showToast('Could not read that image file.');
  reader.onload = () => {
    const image = new Image();
    image.onerror = () => showToast('That image could not be opened.');
    image.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Could not prepare the image for editing.');
        context.drawImage(image, 0, 0);
        addImage(canvas.toDataURL('image/png'), image.naturalWidth, image.naturalHeight, file.name);
      } catch (error) {
        console.error('Could not prepare the uploaded image.', error);
        showToast('Could not prepare that image. Try a smaller image file.');
      }
    };
    image.src = String(reader.result);
  };
  reader.readAsDataURL(file);
  event.currentTarget.value = '';
});

bindNumberField('#prop-x', 'x');
bindNumberField('#prop-y', 'y');
bindNumberField('#prop-width', 'width', 1);
bindNumberField('#prop-height', 'height', 1);

document.querySelector('#prop-text').addEventListener('input', (event) => {
  const object = selectedObject();
  if (object?.type === 'text') {
    object.text = event.currentTarget.value;
    renderPage();
    saveDocument();
  }
});
document.querySelector('#prop-font').addEventListener('change', (event) => {
  const object = selectedObject();
  if (object?.type === 'text') updateObject(object.id, { fontFamily: event.currentTarget.value });
});
document.querySelector('#prop-font-size').addEventListener('change', (event) => {
  const object = selectedObject();
  const size = Number(event.currentTarget.value);
  if (object?.type === 'text' && Number.isFinite(size) && size > 0) updateObject(object.id, { fontSize: Math.min(300, Math.round(size)) });
});
document.querySelector('#prop-color').addEventListener('input', (event) => {
  const object = selectedObject();
  if (object?.type === 'text') updateObject(object.id, { color: event.currentTarget.value });
});
document.querySelector('#prop-opacity').addEventListener('input', (event) => {
  const object = selectedObject();
  if (!object) return;
  object.opacity = Math.max(0, Math.min(100, Number(event.currentTarget.value)));
  document.querySelector('#opacity-value').textContent = `${object.opacity}%`;
  const element = page.querySelector(`[data-id="${CSS.escape(object.id)}"]`);
  if (object.type === 'text') {
    const text = element?.querySelector('.text-content');
    if (text) text.style.opacity = String(object.opacity / 100);
  } else if (object.type === 'image') {
    const image = element?.querySelector('img');
    if (image) image.style.opacity = String(object.opacity / 100);
  } else if (element) {
    const fill = colorWithOpacity(object.fillColor, object.opacity);
    if (object.shapeType === 'triangle') element.style.setProperty('--shape-fill', fill);
    else element.style.backgroundColor = fill;
  }
  saveDocument();
});

function updateShapeColor(event) {
  const object = selectedObject();
  if (object?.type !== 'shape' || object.fillColor === event.currentTarget.value) return;
  object.fillColor = event.currentTarget.value;
  const element = page.querySelector(`[data-id="${CSS.escape(object.id)}"]`);
  if (element) {
    const fill = colorWithOpacity(object.fillColor, getObjectOpacity(object));
    if (object.shapeType === 'triangle') element.style.setProperty('--shape-fill', fill);
    else element.style.backgroundColor = fill;
  }
  saveDocument();
}
document.querySelector('#prop-shape-color').addEventListener('input', updateShapeColor);
document.querySelector('#prop-shape-color').addEventListener('change', updateShapeColor);
document.querySelector('#prop-corner-radius').addEventListener('change', (event) => {
  const object = selectedObject();
  const radius = Number(event.currentTarget.value);
  if (object?.type !== 'shape' || object.shapeType !== 'rounded' || !Number.isFinite(radius)) return;
  const maxRadius = Math.min(object.width, object.height) / 2;
  const cornerRadius = Math.max(0, Math.min(maxRadius, Math.round(radius)));
  updateObject(object.id, { cornerRadius });
  event.currentTarget.value = String(cornerRadius);
});

function toggleInlineMarkup(value, start, end, key) {
  const tags = { bold: ['<b>', '</b>'], italic: ['<i>', '</i>'], underline: ['<u>', '</u>'] };
  const [open, close] = tags[key];
  const selected = value.slice(start, end);
  const hasBoundaryTags = value.slice(start - open.length, start) === open && value.slice(end, end + close.length) === close;
  const hasSelectedTags = selected.includes(open) && selected.includes(close);
  const shouldRemove = hasBoundaryTags || hasSelectedTags;
  const replacement = shouldRemove
    ? selected.replaceAll(open, '').replaceAll(close, '')
    : `${open}${selected}${close}`;
  let text;
  if (hasBoundaryTags) {
    text = `${value.slice(0, start - open.length)}${replacement}${value.slice(end + close.length)}`;
    start -= open.length;
  } else text = `${value.slice(0, start)}${replacement}${value.slice(end)}`;
  return {
    text,
    selectionStart: shouldRemove ? start : start + open.length,
    selectionEnd: shouldRemove ? start + replacement.length : start + open.length + selected.length,
  };
}

function alignSelectedLines(value, selectedStart, selectedEnd, align) {
  const start = value.lastIndexOf('\n', selectedStart - 1) + 1;
  const nextLineBreak = value.indexOf('\n', selectedEnd);
  const end = nextLineBreak === -1 ? value.length : nextLineBreak;
  const selectedLines = value.slice(start, end);
  const aligned = selectedLines.match(/<(left|center|right)>[\s\S]*?<\/\1>/i);
  const withoutAlignment = selectedLines.replace(/<(left|center|right)>|<\/(?:left|center|right)>/gi, '');
  const replacement = aligned?.[1].toLowerCase() === align
    ? withoutAlignment
    : `<${align}>${withoutAlignment}</${align}>`;
  return { text: `${value.slice(0, start)}${replacement}${value.slice(end)}`, selectionStart: start, selectionEnd: start + replacement.length };
}

function applyInlineFormat(key) {
  const object = selectedObject();
  const editor = document.querySelector('#prop-text');
  if (object?.type !== 'text' || document.activeElement !== editor || editor.selectionStart === editor.selectionEnd) return;
  const result = toggleInlineMarkup(editor.value, editor.selectionStart, editor.selectionEnd, key);
  object.text = result.text;
  editor.value = object.text;
  editor.focus();
  editor.setSelectionRange(result.selectionStart, result.selectionEnd);
  renderPage();
  saveDocument();
}

function applyParagraphAlignment(align) {
  const object = selectedObject();
  const editor = document.querySelector('#prop-text');
  if (object?.type !== 'text' || document.activeElement !== editor || editor.selectionStart === editor.selectionEnd) return;
  const result = alignSelectedLines(editor.value, editor.selectionStart, editor.selectionEnd, align);
  object.text = result.text;
  editor.value = object.text;
  editor.focus();
  editor.setSelectionRange(result.selectionStart, result.selectionEnd);
  renderPage();
  saveDocument();
}

[['#toggle-bold', 'bold'], ['#toggle-italic', 'italic'], ['#toggle-underline', 'underline']].forEach(([selector, key]) => {
  document.querySelector(selector).addEventListener('mousedown', (event) => event.preventDefault());
  document.querySelector(selector).addEventListener('click', () => applyInlineFormat(key));
});
document.querySelectorAll('.align-format').forEach((button) => {
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', () => applyParagraphAlignment(button.dataset.align));
});

document.querySelector('#remove-object').addEventListener('click', deleteSelected);
document.querySelector('#add-page').addEventListener('click', addPage);
document.querySelector('#remove-page').addEventListener('click', removePage);
document.querySelector('#paper-size').value = pageSizeId;
document.querySelector('#paper-size').addEventListener('change', (event) => setPaperSize(event.currentTarget.value));
document.querySelector('#zoom-in').addEventListener('click', () => setZoom(zoom + 0.1));
document.querySelector('#zoom-out').addEventListener('click', () => setZoom(zoom - 0.1));
document.querySelector('#export-pdf').addEventListener('click', exportPdf);

window.addEventListener('keydown', (event) => {
  const target = event.target;
  const modifier = event.ctrlKey || event.metaKey;
  if (modifier && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    if (event.shiftKey) redoDocument();
    else undoDocument();
    return;
  }
  if (modifier && event.key.toLowerCase() === 'y') {
    event.preventDefault();
    redoDocument();
    return;
  }
  if (modifier && target instanceof HTMLTextAreaElement && target.id === 'prop-text') {
    const key = event.key.toLowerCase();
    const formatKey = { b: 'bold', i: 'italic', u: 'underline' }[key];
    if (formatKey) {
      event.preventDefault();
      applyInlineFormat(formatKey);
      return;
    }
    if (event.shiftKey && ['l', 'e', 'r'].includes(key)) {
      event.preventDefault();
      applyParagraphAlignment({ l: 'left', e: 'center', r: 'right' }[key]);
      return;
    }
  }
  const isEditing = target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
  if (isEditing) return;
  if (modifier && event.key.toLowerCase() === 'c' && selectedId) {
    event.preventDefault();
    copySelected();
    return;
  }
  if (modifier && event.key.toLowerCase() === 'v' && clipboardObject) {
    event.preventDefault();
    pasteObject();
    return;
  }
  const step = event.shiftKey ? 10 : 1;
  const movement = {
    ArrowLeft: [-step, 0],
    ArrowRight: [step, 0],
    ArrowUp: [0, -step],
    ArrowDown: [0, step],
  }[event.key];
  if (movement && selectedId) {
    event.preventDefault();
    moveSelected(movement[0], movement[1]);
  } else if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId) {
    event.preventDefault();
    deleteSelected();
  } else if (event.key.toLowerCase() === 't' && !event.ctrlKey && !event.metaKey) {
    addText();
  } else if (event.key.toLowerCase() === 'i' && !event.ctrlKey && !event.metaKey) {
    document.querySelector('#image-file').click();
  } else if (event.key.toLowerCase() === 's' && !event.ctrlKey && !event.metaKey) {
    addShape();
  } else if (event.key === 'Escape' && selectedId) {
    selectedId = null;
    selectedIds.clear();
    render();
  } else if (event.key === 'Escape' && !shapeMenu.hidden) {
    shapeMenu.hidden = true;
    shapeButton.setAttribute('aria-expanded', 'false');
  }
});

render();
setZoom(DEFAULT_ZOOM);
