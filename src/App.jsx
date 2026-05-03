import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlignLeft,
  BookOpen,
  Bookmark,
  BookmarkPlus,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileText,
  Highlighter,
  Library,
  Maximize2,
  Menu,
  Minimize2,
  Quote,
  Settings,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;

const STORAGE_KEY = 'lumen-reader-state-v2';
const PDF_DB_NAME = 'lumen-reader-pdfs';
const PDF_STORE_NAME = 'pdf-files';
const emptyDocState = { bookmarks: [], notes: [], highlights: [], history: [] };
const defaultSettings = {
  warmPaper: true,
  largeControls: true,
  extractedText: true,
  ocr: true,
};

const highlightStyles = [
  { id: 'warm', label: 'Warm', color: '#ead9ad' },
  { id: 'sage', label: 'Sage', color: '#d9dfc9' },
  { id: 'rose', label: 'Rose', color: '#ead2c7' },
  { id: 'line', label: 'Line', color: 'underline' },
];

const makeId = () => crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const createDocId = (file) => `${file.name}-${file.size}-${file.lastModified}`;

const readStoredState = () => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {};
  } catch {
    return {};
  }
};

const openPdfDb = () =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(PDF_DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(PDF_STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const putStoredPdf = async (id, file) => {
  const db = await openPdfDb();
  const buffer = await file.arrayBuffer();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(PDF_STORE_NAME, 'readwrite');
    tx.objectStore(PDF_STORE_NAME).put(buffer, id);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
};

const getStoredPdf = async (book) => {
  const db = await openPdfDb();
  const buffer = await new Promise((resolve, reject) => {
    const tx = db.transaction(PDF_STORE_NAME, 'readonly');
    const request = tx.objectStore(PDF_STORE_NAME).get(book.id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  if (!buffer) return null;
  return new File([buffer], book.name, {
    type: 'application/pdf',
    lastModified: book.lastModified ?? Date.now(),
  });
};

const deleteStoredPdf = async (id) => {
  const db = await openPdfDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(PDF_STORE_NAME, 'readwrite');
    tx.objectStore(PDF_STORE_NAME).delete(id);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
};

const isPdfTextItem = (item) => Boolean(item && typeof item.str === 'string');

const totalPdfTextChars = (textContent) =>
  textContent.items.reduce((n, item) => n + (isPdfTextItem(item) ? item.str.length : 0), 0);

/** PDF content-stream order: respects line breaks (hasEOL) and keeps str as emitted. */
const textFromPdfStreamOrder = (textContent) => {
  const lines = [];
  let buf = '';
  for (const item of textContent.items) {
    if (!isPdfTextItem(item)) continue;
    buf += item.str;
    if (item.hasEOL) {
      lines.push(buf.replace(/\s+$/u, ''));
      buf = '';
    }
  }
  if (buf.length) lines.push(buf.replace(/\s+$/u, ''));
  return lines.filter((line) => line.replace(/\s/g, '').length > 0).join('\n');
};

/** Geometry-based reconstruction for multi-column / complex layout when stream order is wrong. */
const textContentSpatialLines = (textContent) => {
  let rowTol = 10;
  textContent.items.forEach((item) => {
    if (!isPdfTextItem(item) || item.str === '') return;
    const t = item.transform;
    const scale = t ? Math.hypot(t[0] ?? 1, t[1] ?? 0) || Math.hypot(t[2] ?? 0, t[3] ?? 1) || 1 : 1;
    rowTol = Math.max(rowTol, Math.min(20, Math.round(scale * 8)));
  });

  const rows = new Map();
  textContent.items.forEach((item) => {
    const raw = item.str;
    if (!isPdfTextItem(item) || raw === '') return;

    const t = item.transform;
    const x = t?.[4] ?? 0;
    const y = t?.[5] ?? 0;
    const scale = t ? Math.hypot(t[0] ?? 1, t[1] ?? 0) || Math.hypot(t[2] ?? 0, t[3] ?? 1) || 1 : 1;

    const rowKey = Math.round(y / rowTol) * rowTol;
    const row = rows.get(rowKey) ?? [];
    const width = item.width ?? (raw.trim() ? raw.trim().length * scale * 3.2 : raw.length * scale * 2);
    row.push({ text: raw, x, width });
    rows.set(rowKey, row);
  });

  return [...rows.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([, row]) => {
      const sorted = row.sort((a, b) => a.x - b.x);
      let lastRight = null;
      return sorted
        .map((cell) => {
          const gap =
            lastRight === null ? 0 : Math.max(0, Math.round((cell.x - lastRight) / Math.max(4, rowTol * 0.35)));
          lastRight = cell.x + cell.width;
          const pad = gap > 0 ? `${' '.repeat(Math.min(gap, 14))}` : '';
          return `${pad}${cell.text}`;
        })
        .join('')
        .replace(/\s+$/u, '');
    })
    .filter((line) => line.replace(/\s/g, '').length > 0)
    .join('\n');
};

/**
 * Prefer PDF stream + hasEOL when it captures enough characters (often closest to “as authored”).
 * Fall back to spatial clustering for two-column and other reorder-heavy pages.
 */
const textContentToLines = (textContent) => {
  const total = totalPdfTextChars(textContent);
  if (!total) return '';

  const stream = textFromPdfStreamOrder(textContent);
  const spatial = textContentSpatialLines(textContent);
  const streamCompact = stream.replace(/\s/g, '').length;
  const spatialCompact = spatial.replace(/\s/g, '').length;
  const newlineCount = (stream.match(/\n/g) ?? []).length;
  const eolFlags = textContent.items.filter((i) => isPdfTextItem(i) && i.hasEOL).length;

  const streamCovers = streamCompact / Math.max(total, 1);
  const streamReasonable =
    streamCovers >= 0.32 &&
    (newlineCount >= 1 || eolFlags >= 1) &&
    !(newlineCount === 0 && stream.length > 500 && eolFlags === 0);

  if (streamReasonable && streamCompact + 8 >= spatialCompact * 0.82) return stream;
  if (spatialCompact > streamCompact * 1.15) return spatial;
  return streamReasonable ? stream : spatial;
};

const shouldRunOcrHeuristic = (extracted) => {
  const compact = extracted.replace(/\s/g, '');
  if (compact.length < 12) return true;
  if (compact.length < 56) {
    const letters = (compact.match(/[a-zA-Z]/g) ?? []).length;
    if (letters / compact.length < 0.32) return true;
  }
  return false;
};

const makeOcrCanvas = (sourceCanvas, scaleFactor = 2.25) => {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const maxDim = 3200;
  let tw = Math.round(w * scaleFactor);
  let th = Math.round(h * scaleFactor);
  const maxOut = Math.max(tw, th);
  if (maxOut > maxDim) {
    const r = maxDim / maxOut;
    tw = Math.round(tw * r);
    th = Math.round(th * r);
  }
  const ocrCanvas = document.createElement('canvas');
  ocrCanvas.width = Math.max(1, tw);
  ocrCanvas.height = Math.max(1, th);
  const ctx = ocrCanvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sourceCanvas, 0, 0, w, h, 0, 0, ocrCanvas.width, ocrCanvas.height);
  return ocrCanvas;
};

const splitIntoLines = (text) => {
  const cleaned = text.replace(/\r/g, '').trim();
  if (!cleaned) return [];
  return cleaned.split('\n').map((line) => line.trimEnd()).filter(Boolean);
};

const buildAllSavedItems = (stored) => {
  const library = stored.__library ?? {};
  return Object.entries(stored)
    .filter(([key]) => !key.startsWith('__'))
    .flatMap(([bookId, state]) => {
      const book = library[bookId];
      if (!book) return [];
      const notes = (state.notes ?? []).map((item) => ({ ...item, bookId, bookName: book.name, collection: 'notes', kind: 'Note' }));
      const highlights = (state.highlights ?? []).map((item) => ({ ...item, bookId, bookName: book.name, collection: 'highlights', kind: 'Highlight' }));
      return [...notes, ...highlights];
    })
    .sort((a, b) => b.createdAt - a.createdAt);
};

export function App() {
  const [pdfFile, setPdfFile] = useState(null);
  const [activeBookId, setActiveBookId] = useState(null);
  const [pdfDoc, setPdfDoc] = useState(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageText, setPageText] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [activePanel, setActivePanel] = useState(null);
  const [stored, setStored] = useState(readStoredState);
  const [selectionText, setSelectionText] = useState('');
  const [pageDirection, setPageDirection] = useState('next');
  const [pendingPage, setPendingPage] = useState(null);

  const settings = { ...defaultSettings, ...(stored.__settings ?? {}) };
  const docId = activeBookId ?? (pdfFile ? createDocId(pdfFile) : 'empty');
  const docState = stored[docId] ?? emptyDocState;
  const uploadedDocs = Object.values(stored.__library ?? {}).sort((a, b) => (b.lastOpenedAt ?? b.uploadedAt) - (a.lastOpenedAt ?? a.uploadedAt));

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  }, [stored]);

  useEffect(() => {
    if (!pdfFile) return;

    const bookId = activeBookId ?? createDocId(pdfFile);
    const url = URL.createObjectURL(pdfFile);
    setPdfDoc(null);
    setIsLoading(true);
    setSelectionText('');

    putStoredPdf(bookId, pdfFile).catch(() => {});

    pdfjsLib
      .getDocument(url)
      .promise.then((doc) => {
        setPdfDoc(doc);
        setStored((current) => ({
          ...current,
          __library: {
            ...(current.__library ?? {}),
            [bookId]: {
              ...(current.__library?.[bookId] ?? {}),
              id: bookId,
              name: pdfFile.name,
              size: pdfFile.size,
              lastModified: pdfFile.lastModified,
              uploadedAt: current.__library?.[bookId]?.uploadedAt ?? Date.now(),
              lastOpenedAt: Date.now(),
              pages: doc.numPages,
            },
          },
        }));
        const savedPage = stored[bookId]?.lastPage ?? 1;
        setPageNumber(Math.min(Math.max(savedPage, 1), doc.numPages));
      })
      .catch(() => setPdfDoc(null))
      .finally(() => setIsLoading(false));

    return () => URL.revokeObjectURL(url);
  }, [activeBookId, pdfFile]);

  useEffect(() => {
    if (!pdfFile || !pdfDoc) return;
    setStored((current) => {
      const previous = current[docId] ?? emptyDocState;
      const withoutCurrent = previous.history.filter((item) => item.page !== pageNumber);
      return {
        ...current,
        __library: {
          ...(current.__library ?? {}),
          [docId]: {
            ...(current.__library?.[docId] ?? {}),
            lastPage: pageNumber,
            lastOpenedAt: Date.now(),
          },
        },
        [docId]: {
          ...previous,
          lastPage: pageNumber,
          history: [{ id: makeId(), page: pageNumber, title: `Page ${pageNumber}`, createdAt: Date.now() }, ...withoutCurrent].slice(0, 20),
        },
      };
    });
  }, [docId, pageNumber, pdfDoc, pdfFile]);

  useEffect(() => {
    if (!pdfDoc || pendingPage === null) return;
    setPageNumber(Math.min(Math.max(pendingPage, 1), pdfDoc.numPages));
    setPendingPage(null);
  }, [pdfDoc, pendingPage]);

  const updateDocState = (updater) => {
    setStored((current) => {
      const previous = current[docId] ?? emptyDocState;
      return { ...current, [docId]: updater(previous) };
    });
  };

  const pageCount = pdfDoc?.numPages ?? 0;
  const isBookmarked = docState.bookmarks.some((bookmark) => bookmark.page === pageNumber);

  const goToPage = useCallback((nextPage) => {
    const safePage = Math.min(Math.max(nextPage, 1), pageCount || 1);
    setPageDirection(safePage >= pageNumber ? 'next' : 'prev');
    setSelectionText('');
    setPageNumber(safePage);
  }, [pageCount, pageNumber]);

  const addBookmark = () => {
    if (!pdfDoc) return;
    updateDocState((state) => {
      if (state.bookmarks.some((bookmark) => bookmark.page === pageNumber)) return state;
      return {
        ...state,
        bookmarks: [
          {
            id: makeId(),
            page: pageNumber,
            title: `Page ${pageNumber}`,
            preview: pageText.slice(0, 120),
            createdAt: Date.now(),
          },
          ...state.bookmarks,
        ],
      };
    });
  };

  const openUploadedBook = async (book, targetPage = null) => {
    setIsLoading(true);
    const file = await getStoredPdf(book);
    if (!file) {
      setIsLoading(false);
      setStored((current) => {
        const nextLibrary = { ...(current.__library ?? {}) };
        delete nextLibrary[book.id];
        return { ...current, __library: nextLibrary };
      });
      return;
    }
    setActiveBookId(book.id);
    setPendingPage(targetPage);
    setPdfFile(file);
    setActivePanel(null);
  };

  const handlePdfFile = (file) => {
    setActiveBookId(createDocId(file));
    setPdfFile(file);
  };

  const removeBook = async (bookId) => {
    await deleteStoredPdf(bookId).catch(() => {});
    setStored((current) => {
      const nextLibrary = { ...(current.__library ?? {}) };
      delete nextLibrary[bookId];
      const { [bookId]: _removedDocState, ...rest } = current;
      return { ...rest, __library: nextLibrary };
    });

    if (bookId === docId) {
      setPdfFile(null);
      setActiveBookId(null);
      setPdfDoc(null);
      setPageText('');
      setSelectionText('');
      setActivePanel(null);
    }
  };

  const removeDocItem = (collection, itemId, targetDocId = docId) => {
    setStored((current) => {
      const previous = current[targetDocId] ?? emptyDocState;
      return {
        ...current,
        [targetDocId]: {
          ...previous,
          [collection]: previous[collection].filter((item) => item.id !== itemId),
        },
      };
    });
  };

  const updateSettings = (nextSettings) => {
    setStored((current) => ({
      ...current,
      __settings: { ...defaultSettings, ...(current.__settings ?? {}), ...nextSettings },
    }));
  };

  const saveSelection = (kind, style = highlightStyles[0]) => {
    const text = selectionText.trim();
    if (!text) return;

    updateDocState((state) => {
      const item = { id: makeId(), page: pageNumber, text, style: style.id, color: style.color, createdAt: Date.now() };
      if (kind === 'highlight') return { ...state, highlights: [item, ...state.highlights] };
      return { ...state, notes: [item, ...state.notes] };
    });

    window.getSelection()?.removeAllRanges();
    setSelectionText('');
  };

  return (
    <div className={`app-shell ${settings.warmPaper ? 'warm-paper' : 'plain-paper'} ${settings.largeControls ? 'large-controls' : ''}`}>
      <TopBar
        compact={Boolean(pdfFile)}
        onMenu={() => setActivePanel('library')}
        onSettings={() => setActivePanel('settings')}
      />

      {!pdfFile ? (
        <UploadScreen
          onFile={handlePdfFile}
          uploadedDocs={uploadedDocs}
          onOpenBook={openUploadedBook}
          onRemoveBook={removeBook}
        />
      ) : (
        <ReaderScreen
          fileName={pdfFile.name}
          pdfDoc={pdfDoc}
          pageNumber={pageNumber}
          pageCount={pageCount}
          pageText={pageText}
          highlights={docState.highlights.filter((highlight) => highlight.page === pageNumber)}
          isLoading={isLoading}
          isBookmarked={isBookmarked}
          direction={pageDirection}
          settings={settings}
          onPageText={setPageText}
          onPrev={() => goToPage(pageNumber - 1)}
          onNext={() => goToPage(pageNumber + 1)}
          onTurnPage={goToPage}
          onBookmark={addBookmark}
          onOpenPanel={setActivePanel}
          onSelection={setSelectionText}
          onSaveSelection={saveSelection}
          selectionText={selectionText}
        />
      )}

      <BottomNav
        openReader={Boolean(pdfFile)}
        activePanel={activePanel}
        onOpenPanel={setActivePanel}
      />

      <LibraryPanel
        open={activePanel === 'library'}
        docState={docState}
        uploadedDocs={uploadedDocs}
        pageNumber={pageNumber}
        canBookmark={Boolean(pdfDoc)}
        onClose={() => setActivePanel(null)}
        onBookmark={addBookmark}
        onJump={(page) => {
          goToPage(page);
          setActivePanel(null);
        }}
        onOpenBook={openUploadedBook}
        onRemoveBook={removeBook}
        onRemoveItem={removeDocItem}
      />

      <NotesPanel
        open={activePanel === 'notes'}
        notes={docState.notes}
        highlights={docState.highlights}
        allSavedItems={buildAllSavedItems(stored)}
        onClose={() => setActivePanel(null)}
        onJump={(page) => {
          goToPage(page);
          setActivePanel(null);
        }}
        onOpenSavedItem={(item) => {
          const book = stored.__library?.[item.bookId];
          if (!book) return;
          if (item.bookId === docId) goToPage(item.page);
          else openUploadedBook(book, item.page);
          setActivePanel(null);
        }}
        onRemoveItem={removeDocItem}
      />

      <SettingsPanel
        open={activePanel === 'settings'}
        settings={settings}
        onSettingsChange={updateSettings}
        onClose={() => setActivePanel(null)}
      />
    </div>
  );
}

function TopBar({ compact, onMenu, onSettings }) {
  return (
    <header className="top-bar">
      <button className="icon-button" aria-label="Open library" onClick={onMenu}>
        <Menu size={22} />
      </button>
      <div className={compact ? 'brand brand-compact' : 'brand'}>Lumen</div>
      <button className="icon-button" aria-label="Open settings" onClick={onSettings}>
        <Settings size={22} />
      </button>
    </header>
  );
}

function UploadScreen({ onFile, uploadedDocs, onOpenBook, onRemoveBook }) {
  const inputRef = useRef(null);

  const handleFiles = (files) => {
    const file = files?.[0];
    if (file && file.type === 'application/pdf') onFile(file);
  };

  return (
    <main className="upload-screen">
      <section className="upload-intro">
        <h1>Add to your library</h1>
        <p>Import a PDF and read it with quieter margins, notes, highlights, and bookmarks.</p>
      </section>

      <section
        className="drop-zone"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          handleFiles(event.dataTransfer.files);
        }}
      >
        <BookOpen className="drop-icon" size={68} strokeWidth={1.4} />
        <h2>Drop your PDF here</h2>
        <p>PDF only for this version. Max recommended size: 50MB.</p>
        <button className="outline-button" onClick={() => inputRef.current?.click()}>
          Select File
        </button>
        <input
          ref={inputRef}
          className="visually-hidden"
          type="file"
          accept="application/pdf"
          onChange={(event) => handleFiles(event.target.files)}
        />
      </section>

      <section className="recent-list" aria-label="Recent files">
        {uploadedDocs.length === 0 ? (
          <p className="empty-upload">Your recent PDFs will appear here after upload.</p>
        ) : (
          uploadedDocs.map((item) => (
            <article className="recent-item removable-row" key={item.id}>
              <button className="recent-main row-open" onClick={() => onOpenBook(item)}>
                <div className="file-thumb">
                  <FileText size={28} />
                </div>
                <div>
                  <h3>{item.name}</h3>
                  <p>
                    {item.pages} pages - page {item.lastPage ?? 1} - opened {new Date(item.lastOpenedAt ?? item.uploadedAt).toLocaleDateString()}
                  </p>
                </div>
              </button>
              <button className="remove-button" onClick={() => onRemoveBook(item.id)} aria-label={`Remove ${item.name}`}>
                <Trash2 size={18} />
              </button>
            </article>
          ))
        )}
      </section>
    </main>
  );
}

function ReaderScreen({
  fileName,
  pdfDoc,
  pageNumber,
  pageCount,
  pageText,
  highlights,
  isLoading,
  isBookmarked,
  direction,
  settings,
  onPageText,
  onPrev,
  onNext,
  onTurnPage,
  onBookmark,
  onOpenPanel,
  onSelection,
  onSaveSelection,
  selectionText,
}) {
  const title = useMemo(() => fileName.replace(/\.pdf$/i, ''), [fileName]);
  const readerRef = useRef(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const el = readerRef.current;
    const onFsChange = () => {
      setIsFullscreen(Boolean(el && document.fullscreenElement === el));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = async () => {
    const el = readerRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement === el) {
        await document.exitFullscreen();
      } else {
        await el.requestFullscreen();
      }
    } catch {
      /* unsupported or denied */
    }
  };

  return (
    <main ref={readerRef} className={`reader-screen ${isFullscreen ? 'reader-fullscreen' : ''}`}>
      <div className="reader-title">
        <span className="reader-title-spacer" aria-hidden />
        <div className="reader-title-center">
          <strong>{title}</strong>
          <span>
            Page {pageNumber} of {pageCount || '...'}
          </span>
        </div>
        <button
          type="button"
          className="reader-fullscreen-btn icon-button"
          aria-label={isFullscreen ? 'Exit full screen' : 'Full screen pages'}
          title={isFullscreen ? 'Exit full screen' : 'Full screen'}
          onClick={toggleFullscreen}
        >
          {isFullscreen ? <Minimize2 size={22} /> : <Maximize2 size={22} />}
        </button>
      </div>

      {selectionText && (
        <SelectionToolbar
          onSaveSelection={onSaveSelection}
          selectionText={selectionText}
        />
      )}

      <TurnBook
        pdfDoc={pdfDoc}
        pageNumber={pageNumber}
        pageCount={pageCount}
        isLoading={isLoading}
        direction={direction}
        ocrEnabled={settings.ocr}
        isFullscreen={isFullscreen}
        onTurn={onTurnPage}
        onPageText={onPageText}
      />

      {settings.extractedText && (
        <SelectableCopy
          pageNumber={pageNumber}
          pageText={pageText}
          highlights={highlights}
          onSelection={onSelection}
        />
      )}

      <div className={`reader-meta ${isFullscreen ? 'reader-meta-compact' : ''}`}>
        <span>{Math.max(0, pageCount - pageNumber)} pages remaining</span>
        <span>{isBookmarked ? 'Bookmarked' : 'Ready'}</span>
      </div>

      <div className="reader-tools">
        <button aria-label="Previous page" onClick={onPrev} disabled={pageNumber <= 1}>
          <ChevronLeft size={18} /> <span>Prev</span>
        </button>
        <button aria-label="Bookmark page" onClick={onBookmark} className={isBookmarked ? 'active-tool' : ''}>
          <Bookmark size={18} /> <span>Mark</span>
        </button>
        <button
          type="button"
          className="reader-tools-fullscreen"
          aria-label={isFullscreen ? 'Exit full screen' : 'Full screen pages'}
          onClick={toggleFullscreen}
        >
          {isFullscreen ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
          <span>{isFullscreen ? 'Exit' : 'Fill'}</span>
        </button>
        <button aria-label="Notes" onClick={() => onOpenPanel('notes')}>
          <Quote size={18} /> <span>Notes</span>
        </button>
        <button aria-label="Next page" onClick={onNext} disabled={pageNumber >= pageCount}>
          <ChevronRight size={18} /> <span>Next</span>
        </button>
      </div>
    </main>
  );
}

function SelectionToolbar({ onSaveSelection, selectionText }) {
  return (
    <div className="selection-toolbar" role="toolbar" aria-label="Selection actions">
      <div className="highlight-swatches" aria-label="Highlight styles">
        {highlightStyles.map((style) => (
          <button
            key={style.id}
            className={style.id === 'line' ? 'swatch swatch-line' : 'swatch'}
            style={style.id === 'line' ? undefined : { '--swatch': style.color }}
            onClick={() => onSaveSelection('highlight', style)}
            aria-label={`${style.label} highlight`}
            title={`${style.label} highlight`}
          />
        ))}
      </div>
      <button onClick={() => onSaveSelection('note', highlightStyles[0])}>
        <StickyNote size={16} /> Note
      </button>
      <button onClick={() => navigator.clipboard?.writeText(selectionText)}>
        <Copy size={16} /> Copy
      </button>
    </div>
  );
}

function TurnBook({ pdfDoc, pageNumber, pageCount, isLoading, direction, ocrEnabled, isFullscreen, onTurn, onPageText }) {
  const bookRef = useRef(null);
  const turnRef = useRef(null);
  const onTurnRef = useRef(onTurn);
  const pageNumberRef = useRef(pageNumber);
  const bookSizeRef = useRef({ width: 360, height: 510 });
  const bookMountGenRef = useRef(0);
  const touchStartRef = useRef(null);
  const [bookSize, setBookSize] = useState({ width: 360, height: 510 });
  const [bookMountGen, setBookMountGen] = useState(0);
  const [turnReady, setTurnReady] = useState(false);

  const setBookRef = useCallback((node) => {
    bookRef.current = node;
    if (node) {
      bookMountGenRef.current += 1;
      setBookMountGen(bookMountGenRef.current);
    }
  }, []);

  pageNumberRef.current = pageNumber;
  bookSizeRef.current = bookSize;

  useEffect(() => {
    onTurnRef.current = onTurn;
  }, [onTurn]);

  useEffect(() => {
    const updateSize = () => {
      const chromeReserve = isFullscreen ? 48 : 230;
      const availableHeight = Math.max(360, window.innerHeight - chromeReserve);
      const width = Math.min(window.innerWidth - 32, 720, Math.floor(availableHeight / 1.38));
      setBookSize({ width, height: Math.round(width * 1.38) });
    };
    updateSize();
    window.addEventListener('resize', updateSize);
    document.addEventListener('fullscreenchange', updateSize);
    return () => {
      window.removeEventListener('resize', updateSize);
      document.removeEventListener('fullscreenchange', updateSize);
    };
  }, [isFullscreen]);

  useEffect(() => {
    if (!pageCount || !pdfDoc) {
      const $book = turnRef.current;
      if ($book) {
        try {
          $book.turn('destroy');
        } catch {
          /* ignore */
        }
        turnRef.current = null;
        setTurnReady(false);
      }
      return;
    }

    if (!bookRef.current) return;

    let disposed = false;

    async function initTurn() {
      const jqueryModule = await import('jquery');
      await import('turn.js');
      if (disposed || !bookRef.current) return;

      const $ = jqueryModule.default ?? jqueryModule;
      const $book = $(bookRef.current);
      if (typeof $book.turn !== 'function') {
        setTurnReady(false);
        return;
      }

      const { width, height } = bookSizeRef.current;
      $book.turn({
        page: pageNumberRef.current,
        pages: pageCount,
        width,
        height,
        display: 'single',
        gradients: true,
        acceleration: true,
        duration: 900,
        elevation: 72,
        when: {
          turned: (_event, page) => onTurnRef.current(page),
        },
      });
      turnRef.current = $book;
      if (!disposed) setTurnReady(true);
    }

    initTurn();

    return () => {
      disposed = true;
      const $book = turnRef.current;
      if ($book) {
        try {
          $book.turn('destroy');
        } catch {
          /* ignore */
        }
        turnRef.current = null;
      }
      setTurnReady(false);
    };
  }, [bookMountGen, pageCount, pdfDoc]);

  useEffect(() => {
    const $book = turnRef.current;
    if (!$book || !turnReady) return;
    try {
      $book.turn('size', bookSize.width, bookSize.height);
    } catch {
      setTurnReady(false);
    }
  }, [bookSize.height, bookSize.width, turnReady]);

  useEffect(() => {
    const $book = turnRef.current;
    if (!$book) return;
    try {
      if ($book.turn('page') !== pageNumber) $book.turn('page', pageNumber);
    } catch {
      setTurnReady(false);
    }
  }, [pageNumber]);

  const turnTo = (target) => {
    if (target < 1 || target > pageCount) return;

    const $book = turnRef.current;
    if ($book && turnReady) {
      try {
        if (target > pageNumber) $book.turn('next');
        else if (target < pageNumber) $book.turn('previous');
        return;
      } catch {
        setTurnReady(false);
      }
    }

    onTurn(target);
  };

  const handlePointerUp = (event) => {
    if (event.target.closest('button')) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    if (x > rect.width * 0.58) turnTo(pageNumber + 1);
    if (x < rect.width * 0.42) turnTo(pageNumber - 1);
  };

  const handleTouchStart = (event) => {
    const touch = event.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
  };

  const handleTouchEnd = (event) => {
    const start = touchStartRef.current;
    const touch = event.changedTouches[0];
    touchStartRef.current = null;
    if (!start || !touch) return;

    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) < 42 || Math.abs(dx) < Math.abs(dy) * 1.15) return;
    turnTo(dx < 0 ? pageNumber + 1 : pageNumber - 1);
  };

  return (
    <section className={`page-stage page-${direction}`}>
      {isLoading && <div className="page-loading">Loading PDF...</div>}
      <div
        ref={setBookRef}
        className={`turn-book ${turnReady ? 'turn-ready' : 'turn-fallback'}`}
        style={{ width: bookSize.width, height: bookSize.height }}
        onPointerUp={handlePointerUp}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
      >
        <button className="page-hit-area page-hit-prev" onClick={() => turnTo(pageNumber - 1)} aria-label="Turn to previous page" />
        <button className="page-hit-area page-hit-next" onClick={() => turnTo(pageNumber + 1)} aria-label="Turn to next page" />
        {Array.from({ length: pageCount || 1 }, (_, index) => {
          const page = index + 1;
          const shouldRender = Math.abs(page - pageNumber) <= 2;
          return (
            <div className={`turn-page-shell ${page === pageNumber ? 'active-turn-page' : ''}`} key={page}>
              {shouldRender ? (
                <PageCanvas
                  pdfDoc={pdfDoc}
                  pageNumber={page}
                  active={page === pageNumber}
                  width={bookSize.width}
                  height={bookSize.height}
                  ocrEnabled={ocrEnabled}
                  onPageText={onPageText}
                />
              ) : (
                <div className="page-placeholder">Page {page}</div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function PageCanvas({ pdfDoc, pageNumber, active, width, height, ocrEnabled, onPageText }) {
  const canvasRef = useRef(null);
  const renderSeqRef = useRef(0);
  const [rendering, setRendering] = useState(false);
  const [ocrRunning, setOcrRunning] = useState(false);

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return;
    const seq = ++renderSeqRef.current;
    let cancelled = false;

    async function renderPage() {
      setRendering(true);
      if (active) onPageText('');
      const page = await pdfDoc.getPage(pageNumber);
      if (cancelled || seq !== renderSeqRef.current) return;

      const baseViewport = page.getViewport({ scale: 1 });
      const scale = Math.min((width - 8) / baseViewport.width, (height - 8) / baseViewport.height);
      const viewport = page.getViewport({ scale });
      const canvas = canvasRef.current;
      const context = canvas.getContext('2d', { alpha: false });

      const cssW = Math.floor(viewport.width);
      const cssH = Math.floor(viewport.height);
      const dpr = window.devicePixelRatio || 1;
      let outputScale = Math.min(2.85, Math.max(dpr * 1.28, 1.62));
      let bufW = Math.ceil(cssW * outputScale);
      let bufH = Math.ceil(cssH * outputScale);
      const MAX_CANVAS = 8192;
      const maxBuf = Math.max(bufW, bufH);
      if (maxBuf > MAX_CANVAS) {
        const r = MAX_CANVAS / maxBuf;
        outputScale *= r;
        bufW = Math.ceil(cssW * outputScale);
        bufH = Math.ceil(cssH * outputScale);
      }

      canvas.width = bufW;
      canvas.height = bufH;
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      context.setTransform(outputScale, 0, 0, outputScale, 0, 0);
      context.clearRect(0, 0, cssW, cssH);
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';

      await page.render({
        canvasContext: context,
        viewport,
        intent: 'print',
        background: 'white',
      }).promise;
      if (cancelled || seq !== renderSeqRef.current) return;

      if (active) {
        const text = await page.getTextContent({
          disableNormalization: true,
          includeMarkedContent: false,
        });
        if (cancelled || seq !== renderSeqRef.current) return;

        const extracted = textContentToLines(text);
        if (seq === renderSeqRef.current) onPageText(extracted);

        if (ocrEnabled && shouldRunOcrHeuristic(extracted)) {
          let worker;
          try {
            setOcrRunning(true);
            const { createWorker, PSM } = await import('tesseract.js');
            const ocrCanvas = makeOcrCanvas(canvas);
            worker = await createWorker('eng');
            await worker.setParameters({
              tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
              preserve_interword_spaces: '1',
            });
            const result = await worker.recognize(ocrCanvas);
            const ocrText = result?.data?.text?.trim() ?? '';
            if (!cancelled && seq === renderSeqRef.current && ocrText) onPageText(ocrText);
          } catch {
            if (!cancelled && seq === renderSeqRef.current && !extracted.replace(/\s/g, '')) onPageText('');
          } finally {
            if (worker) await worker.terminate().catch(() => {});
            if (seq === renderSeqRef.current) setOcrRunning(false);
          }
        }
      }
      if (seq === renderSeqRef.current) setRendering(false);
    }

    renderPage();
    return () => {
      cancelled = true;
    };
  }, [active, height, ocrEnabled, onPageText, pageNumber, pdfDoc, width]);

  return (
    <div className="pdf-page book-canvas-page">
      {(rendering || ocrRunning) && <div className="page-loading inline-loading">{ocrRunning ? 'Reading scan...' : 'Preparing page...'}</div>}
      <canvas ref={canvasRef} />
    </div>
  );
}

function SelectableCopy({ pageNumber, pageText, highlights, onSelection }) {
  const lines = useMemo(() => splitIntoLines(pageText), [pageText]);
  const rootRef = useRef(null);
  const touchInsideRef = useRef(false);

  const captureSelection = useCallback(() => {
    const root = rootRef.current;
    const sel = window.getSelection();
    if (!root || !sel || sel.rangeCount === 0) {
      onSelection('');
      return;
    }
    if (!root.contains(sel.anchorNode)) {
      onSelection('');
      return;
    }
    onSelection(sel.toString());
  }, [onSelection]);

  useEffect(() => {
    const onSelChange = () => captureSelection();
    document.addEventListener('selectionchange', onSelChange);
    return () => document.removeEventListener('selectionchange', onSelChange);
  }, [captureSelection]);

  return (
    <div
      ref={rootRef}
      className="selectable-copy"
      onMouseUp={captureSelection}
      onTouchStart={(event) => {
        touchInsideRef.current = Boolean(rootRef.current?.contains(event.target));
      }}
      onTouchEnd={(event) => {
        if (touchInsideRef.current) {
          event.stopPropagation();
          captureSelection();
        }
        touchInsideRef.current = false;
      }}
    >
      <div className="copy-heading">
        <Highlighter size={16} />
        <span>Select text below to save a highlight or quote</span>
      </div>
      {lines.length === 0 ? (
        <p className="empty-copy">No selectable text was found yet. If this is a scan, OCR will try to read the page.</p>
      ) : (
        lines.map((line, index) => (
          <div className="text-line" key={`${pageNumber}-${index}`}>
            <HighlightedText text={line} highlights={highlights} />
          </div>
        ))
      )}
    </div>
  );
}

function HighlightedText({ text, highlights }) {
  const parts = useMemo(() => {
    if (!highlights.length) return null;

    const lower = text.toLowerCase();
    const occurrences = [];
    for (const h of highlights) {
      const needle = (h.text ?? '').toLowerCase();
      if (!needle) continue;
      let from = 0;
      while (from <= text.length - needle.length) {
        const i = lower.indexOf(needle, from);
        if (i < 0) break;
        occurrences.push({ start: i, end: i + h.text.length, h });
        from = i + 1;
      }
    }
    if (occurrences.length === 0) return null;

    const cuts = new Set([0, text.length]);
    occurrences.forEach((o) => {
      cuts.add(o.start);
      cuts.add(o.end);
    });
    const sortedCuts = [...cuts].sort((a, b) => a - b);

    const nodes = [];
    for (let k = 0; k < sortedCuts.length - 1; k += 1) {
      const a = sortedCuts[k];
      const b = sortedCuts[k + 1];
      if (a >= b) continue;
      const covering = occurrences.filter((o) => o.start <= a && o.end >= b);
      if (covering.length === 0) {
        nodes.push(text.slice(a, b));
        continue;
      }
      const winner = covering.reduce((best, o) => {
        const bc = best.h.createdAt ?? 0;
        const oc = o.h.createdAt ?? 0;
        if (oc < bc) return o;
        if (oc === bc && String(o.h.id ?? '') < String(best.h.id ?? '')) return o;
        return best;
      });
      const h = winner.h;
      nodes.push(
        <mark
          key={`${h.id}-${a}-${b}`}
          className={h.style === 'line' ? 'marked marked-line' : 'marked'}
          style={h.style === 'line' ? undefined : { '--mark': h.color }}
        >
          {text.slice(a, b)}
        </mark>,
      );
    }
    return nodes;
  }, [text, highlights]);

  if (!parts) return text;
  return parts;
}

function BottomNav({ openReader, activePanel, onOpenPanel }) {
  return (
    <nav className="bottom-nav" aria-label="Primary">
      <button className={openReader && !activePanel ? 'active' : ''} onClick={() => onOpenPanel(null)}>
        <BookOpen size={22} />
        <span>Read</span>
      </button>
      <button className={activePanel === 'library' ? 'active' : ''} onClick={() => onOpenPanel('library')}>
        <AlignLeft size={22} />
        <span>Library</span>
      </button>
      <button className={activePanel === 'notes' ? 'active' : ''} onClick={() => onOpenPanel('notes')}>
        <Quote size={22} />
        <span>Notes</span>
      </button>
    </nav>
  );
}

function LibraryPanel({
  open,
  docState,
  uploadedDocs,
  pageNumber,
  canBookmark,
  onClose,
  onBookmark,
  onJump,
  onOpenBook,
  onRemoveBook,
  onRemoveItem,
}) {
  const [tab, setTab] = useState('bookmarks');
  if (!open) return null;

  const tabItems = {
    bookmarks: docState.bookmarks,
    highlights: docState.highlights,
    history: docState.history,
  };

  return (
    <aside className="panel">
      <PanelHeader title="Your Library" subtitle="Bookmarks & saved snippets" onClose={onClose} />
      <div className="tabs">
        {['bookmarks', 'highlights', 'history'].map((item) => (
          <button key={item} className={tab === item ? 'active' : ''} onClick={() => setTab(item)}>
            {item}
          </button>
        ))}
      </div>

      {tab === 'bookmarks' && (
        <button className="dark-action" onClick={onBookmark} disabled={!canBookmark}>
          <BookmarkPlus size={18} /> Add Current Page
        </button>
      )}

      <div className="panel-list">
        {tabItems[tab].length === 0 ? (
          <p className="empty-copy">No {tab} saved yet.</p>
        ) : (
          tabItems[tab].map((item) => (
            <article className="bookmark-row removable-row" key={item.id}>
              <button className="row-open" onClick={() => onJump(item.page)}>
                <strong>
                  Page {item.page}
                  {item.page === pageNumber && <span>Current location</span>}
                </strong>
                <em>{item.text ?? item.preview ?? item.title ?? 'Saved reading position'}</em>
              </button>
              <button className="remove-button" onClick={() => onRemoveItem(tab, item.id)} aria-label={`Remove ${tab} item`}>
                <Trash2 size={18} />
              </button>
            </article>
          ))
        )}

        {tab === 'history' && uploadedDocs.length > 0 && (
          <div className="uploaded-group">
            <h3>Uploaded PDFs</h3>
            {uploadedDocs.map((item) => (
              <article className="library-row removable-row" key={item.id}>
                <button className="library-main row-open" onClick={() => onOpenBook(item)}>
                  <Library size={18} />
                  <div>
                    <strong>{item.name}</strong>
                    <span>{item.pages} pages - page {item.lastPage ?? 1}</span>
                  </div>
                </button>
                <button className="remove-button" onClick={() => onRemoveBook(item.id)} aria-label={`Remove ${item.name}`}>
                  <Trash2 size={18} />
                </button>
              </article>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}

function NotesPanel({ open, notes, highlights, allSavedItems, onClose, onJump, onOpenSavedItem, onRemoveItem }) {
  const [tab, setTab] = useState('notes');
  if (!open) return null;

  const items = [...(tab === 'notes' ? notes : tab === 'highlights' ? highlights : allSavedItems)].sort((a, b) => b.createdAt - a.createdAt);
  return (
    <aside className="panel notes-panel">
      <PanelHeader title="Reflections" subtitle="Curated wisdom & personal notes" onClose={onClose} />
      <div className="tabs">
        <button className={tab === 'notes' ? 'active' : ''} onClick={() => setTab('notes')}>
          Notes
        </button>
        <button className={tab === 'highlights' ? 'active' : ''} onClick={() => setTab('highlights')}>
          Highlights
        </button>
        <button className={tab === 'all' ? 'active' : ''} onClick={() => setTab('all')}>
          All Saved
        </button>
      </div>
      <div className="panel-list">
        {items.length === 0 ? (
          <p className="empty-copy">Select text in the reader to save a {tab === 'notes' ? 'note' : tab === 'highlights' ? 'highlight' : 'quote'}.</p>
        ) : (
          items.map((item) => (
            <article className="note-card removable-row" key={item.id}>
              <button className="row-open" onClick={() => (tab === 'all' ? onOpenSavedItem(item) : onJump(item.page))}>
                <Quote size={28} />
                <q>{item.text}</q>
                <span>
                  {item.kind ?? (tab === 'notes' ? 'Note' : 'Highlight')} - p. {item.page}
                  {tab === 'all' && ` - ${item.bookName}`}
                </span>
              </button>
              <button
                className="remove-button"
                onClick={() => onRemoveItem(item.collection ?? tab, item.id, item.bookId)}
                aria-label={`Remove ${tab} item`}
              >
                <Trash2 size={18} />
              </button>
            </article>
          ))
        )}
      </div>
    </aside>
  );
}

function SettingsPanel({ open, settings, onSettingsChange, onClose }) {
  if (!open) return null;
  const toggle = (key) => onSettingsChange({ [key]: !settings[key] });

  return (
    <aside className="panel">
      <PanelHeader title="Settings" subtitle="Reading preferences" onClose={onClose} />
      <div className="settings-list">
        <label>
          <span>Warm paper mode</span>
          <input type="checkbox" checked={settings.warmPaper} onChange={() => toggle('warmPaper')} />
        </label>
        <label>
          <span>Large touch controls</span>
          <input type="checkbox" checked={settings.largeControls} onChange={() => toggle('largeControls')} />
        </label>
        <label>
          <span>Selectable extracted text</span>
          <input type="checkbox" checked={settings.extractedText} onChange={() => toggle('extractedText')} />
        </label>
        <label>
          <span>OCR scanned pages</span>
          <input type="checkbox" checked={settings.ocr} onChange={() => toggle('ocr')} />
        </label>
      </div>
    </aside>
  );
}

function PanelHeader({ title, subtitle, onClose }) {
  return (
    <header className="panel-header">
      <div>
        <h2>{title}</h2>
        <p>{subtitle}</p>
      </div>
      <button className="icon-button" onClick={onClose} aria-label="Close panel">
        <X size={26} />
      </button>
    </header>
  );
}
