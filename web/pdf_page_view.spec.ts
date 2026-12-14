import { AnnotationMode, RenderingCancelledException } from "pdfjs-lib";
import { PageViewport } from "pdfjs/display/page_viewport.js";
import { PDFPageView } from "./pdf_page_view.js";
import { TextLayerMode } from "./ui_utils.js";

// A pdfPage stub whose text content, annotations and rendering finish only when the test says so.
function createPdfPageStub() {
  const pendingTextContents: Array<(textContent: unknown) => void> = [];
  const pendingAnnotations: Array<(annotations: unknown[]) => void> = [];
  const pendingRenders: Array<() => void> = [];
  const pdfPage = {
    rotate: 0,
    isPureXfa: false,
    filterFactory: null,
    view: [0, 0, 595, 842],
    getViewport({ scale, rotation = 0 }: { scale: number; rotation?: number }) {
      return new PageViewport({
        viewBox: [0, 0, 595, 842],
        userUnit: 1,
        scale,
        rotation,
      });
    },
    getTextContent() {
      return new Promise(resolve => pendingTextContents.push(resolve));
    },
    // Only requested by the annotation layer, which the page view builds unless its annotation mode is DISABLE.
    getAnnotations() {
      return new Promise<unknown[]>(resolve =>
        pendingAnnotations.push(resolve)
      );
    },
    render() {
      // Like pdf.js's RenderTask: cancel() synchronously rejects the promise with a
      // RenderingCancelledException and reports it to onError; a cancelled render never completes.
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      let settled = false;
      const renderTask = {
        promise,
        separateAnnots: false,
        isWorkerRendering: false,
        onError: undefined as ((error: unknown) => void) | undefined,
        cancel(extraDelay = 0) {
          if (settled) {
            return;
          }
          settled = true;
          const error = new RenderingCancelledException(
            "Rendering cancelled, page 1",
            extraDelay
          );
          reject(error);
          renderTask.onError?.(error);
        },
      };
      pendingRenders.push(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      return renderTask;
    },
    getStructTree: () => Promise.resolve(null),
    cleanup: () => {},
  };
  return { pdfPage, pendingTextContents, pendingAnnotations, pendingRenders };
}

function createPageView({ annotationMode = AnnotationMode.DISABLE } = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  // The page view only dispatches and the word layer only (un)subscribes: no listener is needed.
  const eventBus = { on: () => {}, off: () => {}, dispatch: () => {} };
  const { pdfPage, pendingTextContents, pendingAnnotations, pendingRenders } =
    createPdfPageStub();
  const pageView = new PDFPageView({
    container,
    eventBus,
    id: 1,
    scale: 1,
    defaultViewport: pdfPage.getViewport({ scale: 1 }),
    textLayerMode: TextLayerMode.DISABLE,
    annotationMode,
    l10n: { translate: () => {}, pause: () => {}, resume: () => {} },
    layerProperties: { linkService: { eventBus } },
    baseViewer: {
      isInPresentationMode: false,
      findController: null,
      cursorTools: null,
      customConfig: { placeholdersConfig: { list: [], current: null } },
      customViewer: {},
    },
  });
  pageView.setPdfPage(pdfPage);
  return { pageView, pendingTextContents, pendingAnnotations, pendingRenders };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const emptyTextContent = () => ({ items: [], styles: {} });

function canvasesInCanvasWrapper(pageView: PDFPageView) {
  return pageView.div.querySelectorAll("div.canvasWrapper > canvas").length;
}

describe("PDFPageView.draw", () => {
  it("puts the page canvas in its canvasWrapper", async () => {
    const { pageView, pendingTextContents, pendingRenders } = createPageView();

    const drawing = pageView.draw();
    await flush();
    pendingTextContents.forEach(resolve => resolve(emptyTextContent()));
    await flush();
    pendingRenders.forEach(resolve => resolve());
    await drawing;
    await flush();

    expect(canvasesInCanvasWrapper(pageView)).toBe(1);
  });

  it("DR-24186: still puts the page canvas in its canvasWrapper when the zoom changes during the draw", async () => {
    const { pageView, pendingTextContents, pendingRenders } = createPageView();

    const firstDrawing = pageView.draw();
    await flush();
    expect(pendingTextContents).toHaveLength(1);

    // Zoom « Taille réelle » while the first draw renders its canvas and its text content loads,
    // then the rendering queue draws the page again (its state is back to INITIAL).
    pageView.update({ scale: 1.25 });
    const secondDrawing = pageView.draw();
    await flush();

    pendingTextContents.forEach(resolve => resolve(emptyTextContent()));
    await flush();
    pendingRenders.forEach(resolve => resolve());
    await Promise.all([firstDrawing, secondDrawing]);
    await flush();

    expect(pageView.div.getAttribute("data-loaded")).toBe("true");
    expect(canvasesInCanvasWrapper(pageView)).toBe(1);
  });

  it("DR-24186: does not render the word layer of a draw cancelled by a zoom change while its text content loads", async () => {
    const { pageView, pendingTextContents, pendingRenders } = createPageView();
    const pending = Symbol("pending");
    // The sentinel settles after the pending microtasks, so an already resolved promise wins the race.
    const settledOrPending = (promise: Promise<unknown>) =>
      Promise.race([
        promise.then(() => "resolved"),
        flush().then(() => pending),
      ]);

    pageView.draw();
    await flush();
    const firstWordLayer = pageView.wordLayer;
    expect(firstWordLayer).toBeTruthy();
    expect(pendingTextContents).toHaveLength(1);
    expect(pendingRenders).toHaveLength(1);

    // The canvas of the first draw is finished; its word layer still waits for the text content.
    pendingRenders[0]();
    await flush();

    // Zoom change, then the rendering queue draws the page again.
    pageView.update({ scale: 1.25 });
    const secondDrawing = pageView.draw();
    await flush();
    expect(pendingTextContents).toHaveLength(2);

    // Only the text content of the first, cancelled, draw arrives.
    pendingTextContents[0](emptyTextContent());
    await flush();

    expect(firstWordLayer.wordCanvas).toBeUndefined();
    expect(await settledOrPending(pageView.wordLayerHasRenderedPromise)).toBe(
      pending
    );

    // The second draw finishes.
    pendingTextContents[1](emptyTextContent());
    await flush();
    pendingRenders.slice(1).forEach(resolve => resolve());
    await secondDrawing;
    await flush();

    expect(await settledOrPending(pageView.wordLayerHasRenderedPromise)).toBe(
      "resolved"
    );
    expect(pageView.wordLayer).not.toBe(firstWordLayer);
    expect(pageView.wordLayer.wordCanvas).toBeDefined();
    expect(canvasesInCanvasWrapper(pageView)).toBe(1);
  });

  it("DR-24186: does not render the word layer of a draw cancelled by a zoom change while its annotation layer renders", async () => {
    const {
      pageView,
      pendingTextContents,
      pendingAnnotations,
      pendingRenders,
    } = createPageView({
      annotationMode: AnnotationMode.ENABLE_FORMS,
    });
    const pending = Symbol("pending");
    // The sentinel settles after the pending microtasks, so an already resolved promise wins the race.
    const settledOrPending = (promise: Promise<unknown>) =>
      Promise.race([
        promise.then(() => "resolved"),
        flush().then(() => pending),
      ]);

    pageView.draw();
    await flush();
    const firstWordLayer = pageView.wordLayer;
    expect(firstWordLayer).toBeTruthy();
    expect(pendingTextContents).toHaveLength(1);
    expect(pendingRenders).toHaveLength(1);

    // The text content and the canvas of the first draw are finished; it now waits for its annotations.
    pendingTextContents[0](emptyTextContent());
    pendingRenders[0]();
    await flush();
    expect(pendingAnnotations).toHaveLength(1);

    // Zoom change, then the rendering queue draws the page again.
    pageView.update({ scale: 1.25 });
    const secondDrawing = pageView.draw();
    await flush();
    expect(pendingTextContents).toHaveLength(2);
    const secondWordLayer = pageView.wordLayer;
    expect(secondWordLayer).not.toBe(firstWordLayer);

    // The text content of the second draw arrives, then the annotations of the first, cancelled, draw.
    pendingTextContents[1](emptyTextContent());
    await flush();
    pendingAnnotations[0]([]);
    await flush();
    await flush();

    // The second draw's canvas is still rendering: nobody may have rendered its word layer yet.
    expect(secondWordLayer.wordCanvas).toBeUndefined();
    expect(await settledOrPending(pageView.wordLayerHasRenderedPromise)).toBe(
      pending
    );

    // The second draw finishes.
    pendingRenders.slice(1).forEach(resolve => resolve());
    await flush();
    pendingAnnotations.slice(1).forEach(resolve => resolve([]));
    await secondDrawing;
    await flush();

    expect(await settledOrPending(pageView.wordLayerHasRenderedPromise)).toBe(
      "resolved"
    );
    expect(pageView.wordLayer).toBe(secondWordLayer);
    expect(secondWordLayer.wordCanvas).toBeDefined();
    expect(canvasesInCanvasWrapper(pageView)).toBe(1);
  });
});
