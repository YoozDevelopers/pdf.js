import { PageViewport } from "pdfjs/display/page_viewport.js";
import { PDFViewer } from "./pdf_viewer.js";

// A document whose pages are given or refused only when the test says so.
function createDocumentStub(numPages: number) {
  const pages = new Map<
    number,
    { resolve: (page: unknown) => void; reject: (reason: Error) => void }
  >();
  const pdfPage = (pageNumber: number) => ({
    pageNumber,
    rotate: 0,
    isPureXfa: false,
    view: [0, 0, 595, 842],
    userUnit: 1,
    getViewport({ scale, rotation = 0 }: { scale: number; rotation?: number }) {
      return new PageViewport({
        viewBox: [0, 0, 595, 842],
        userUnit: 1,
        scale,
        rotation,
      });
    },
  });
  const pdfDocument = {
    numPages,
    isPureXfa: false,
    loadingParams: { disableAutoFetch: false },
    annotationStorage: { size: 0 },
    getPage(pageNumber: number) {
      return new Promise((resolve, reject) =>
        pages.set(pageNumber, { resolve, reject })
      );
    },
    getOptionalContentConfig: () => Promise.resolve(null),
    getPermissions: () => Promise.resolve(null),
    getMetadata: () => new Promise(() => {}),
    getJSActions: () => Promise.resolve(null),
  };
  return {
    pdfDocument,
    give: (pageNumber: number) =>
      pages.get(pageNumber)?.resolve(pdfPage(pageNumber)),
    refuse: (pageNumber: number) =>
      pages.get(pageNumber)?.reject(new Error("Transport destroyed")),
    asked: (pageNumber: number) => pages.has(pageNumber),
  };
}

const nextTimer = () => new Promise(resolve => setTimeout(resolve));

// The event bus and translations the viewer uses, without the browser APIs the tests lack.
const eventBus = {
  on: () => {},
  off: () => {},
  _on: () => {},
  _off: () => {},
  dispatch: vi.fn(),
};
// How many times the viewer sent an event, by name.
const dispatched = (name: string) =>
  eventBus.dispatch.mock.calls.filter(([eventName]) => eventName === name)
    .length;
const l10n = {
  pause: () => {},
  resume: () => {},
  translate: () => Promise.resolve(),
};

describe("PDFViewer.setDocument (DR-24186)", () => {
  it("should not settle the pages of a document with the late pages of the document it replaced", async () => {
    const container = document.createElement("div");
    const viewerDiv = document.createElement("div");
    container.append(viewerDiv);
    document.body.append(container);
    const pdfViewer = new PDFViewer({
      container,
      viewer: viewerDiv,
      eventBus,
      l10n,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    // a 3-page document, replaced while its pages 2 and 3 are still being read
    const replaced = createDocumentStub(3);
    pdfViewer.setDocument(replaced.pdfDocument);
    replaced.give(1);
    await nextTimer();
    expect(replaced.asked(3)).toBe(true);

    // the viewer closes it, then shows the next document, whose first page is still being read
    pdfViewer.setDocument(null);
    const next = createDocumentStub(2);
    pdfViewer.setDocument(next.pdfDocument);
    let nextPagesReady = false;
    pdfViewer.pagesPromise.then(
      () => (nextPagesReady = true),
      () => (nextPagesReady = true)
    );

    // the pages of the replaced document come back late, refused as its loading was destroyed
    eventBus.dispatch.mockClear();
    replaced.refuse(2);
    replaced.refuse(3);
    await nextTimer();
    expect(nextPagesReady).toBe(false);
    expect(dispatched("pagesloaded")).toBe(0);

    next.give(1);
    await nextTimer();
    next.give(2);
    await nextTimer();
    expect(nextPagesReady).toBe(true);
    expect(pdfViewer.pagesCount).toBe(2);
    expect(dispatched("pagesloaded")).toBe(1);
    expect(eventBus.dispatch).toHaveBeenCalledWith(
      "pagesloaded",
      expect.objectContaining({ pagesCount: 2 })
    );

    container.remove();
  });

  it("should not settle the pages of a document when the first page of the document it replaced is refused", async () => {
    const container = document.createElement("div");
    const viewerDiv = document.createElement("div");
    container.append(viewerDiv);
    document.body.append(container);
    const pdfViewer = new PDFViewer({
      container,
      viewer: viewerDiv,
      eventBus,
      l10n,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    // a document replaced while its first page is still being read
    const replaced = createDocumentStub(3);
    pdfViewer.setDocument(replaced.pdfDocument);
    pdfViewer.setDocument(null);
    const next = createDocumentStub(1);
    pdfViewer.setDocument(next.pdfDocument);
    let nextPages = "pending";
    pdfViewer.pagesPromise.then(
      () => (nextPages = "resolved"),
      () => (nextPages = "rejected")
    );

    replaced.refuse(1);
    await nextTimer();
    expect(nextPages).toBe("pending");

    next.give(1);
    await nextTimer();
    expect(nextPages).toBe("resolved");

    container.remove();
  });

  it("should not set the late pages of a replaced document on the views of the document that replaced it", async () => {
    const container = document.createElement("div");
    const viewerDiv = document.createElement("div");
    container.append(viewerDiv);
    document.body.append(container);
    const pdfViewer = new PDFViewer({
      container,
      viewer: viewerDiv,
      eventBus,
      l10n,
    });

    // a 3-page document, replaced while its pages 2 and 3 are still being read
    const replaced = createDocumentStub(3);
    pdfViewer.setDocument(replaced.pdfDocument);
    let replacedPages = "pending";
    pdfViewer.pagesPromise.then(
      () => (replacedPages = "resolved"),
      () => (replacedPages = "rejected")
    );
    replaced.give(1);
    await nextTimer();
    expect(replaced.asked(3)).toBe(true);

    // the next document has 2 pages, its views are built, its page 2 is still being read
    pdfViewer.setDocument(null);
    const next = createDocumentStub(2);
    pdfViewer.setDocument(next.pdfDocument);
    next.give(1);
    await nextTimer();
    expect(next.asked(2)).toBe(true);

    // the pages 2 and 3 of the replaced document come back late, read all the same
    replaced.give(2);
    replaced.give(3);
    await nextTimer();
    expect(pdfViewer.getPageView(1).pdfPage).toBeFalsy();
    // they still settle the pages of their own document
    expect(replacedPages).toBe("resolved");

    next.give(2);
    await nextTimer();
    expect(pdfViewer.getPageView(1).pdfPage).toBeTruthy();
    await expect(pdfViewer.pagesPromise).resolves.toBeUndefined();

    container.remove();
  });
});
