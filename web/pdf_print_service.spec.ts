import { Window } from "happy-dom";
import { PDFPrintServiceFactory } from "./pdf_print_service.js";

// DR-31071: the print window is an about:blank popup, which inherits the Content-Security-Policy of the page
// that opens it. Under a policy whose script-src has no 'unsafe-inline', the browser never runs an inline
// <script> written into that window.

// The window that window.open() gives to the print service: a real (happy-dom) window, already loaded as
// about:blank, whose inline scripts run or not as the policy of the opener page allows.
async function createPrintWindow({
  inlineScriptsAllowed,
}: {
  inlineScriptsAllowed: boolean;
}) {
  const printWindow = new Window({
    url: "about:blank",
    settings: {
      enableJavaScriptEvaluation: inlineScriptsAllowed,
      suppressInsecureJavaScriptEnvironmentWarning: true,
    },
  });
  const print = vi.fn();
  const close = vi.fn();
  printWindow.print = print;
  printWindow.close = close;
  await printWindow.happyDOM.waitUntilComplete();
  // What the browser does once the document written by the print service is closed: it fires the window's load
  // (happy-dom fires it only for the first document of a window), whose handlers then run.
  const printDocumentLoaded = async () => {
    await printWindow.happyDOM.waitUntilComplete();
    printWindow.dispatchEvent(new printWindow.Event("load"));
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  };
  return { printWindow, print, close, printDocumentLoaded };
}

describe("PDFPrintService.performPrint", () => {
  let service: ReturnType<typeof PDFPrintServiceFactory.createPrintService>;

  beforeEach(() => {
    // What the service needs from the viewer to tidy up after a print (destroy).
    document.body.innerHTML = `
      <dialog id="printServiceDialog">
        <progress value="0" max="100"></progress>
        <span class="relative-progress"></span>
        <button id="printCancel"></button>
      </dialog>
      <div id="printContainer">
        <div class="printedPage"><img src="blob:http://localhost/page-1"></div>
        <div class="printedPage"><img src="blob:http://localhost/page-2"></div>
      </div>`;
    PDFPrintServiceFactory.initGlobals({
      overlayManager: {
        register: () => Promise.resolve(),
        closeIfActive: () => Promise.resolve(),
      },
    });
    service = PDFPrintServiceFactory.createPrintService({
      pdfDocument: { getOptionalContentConfig: () => Promise.resolve(null) },
      pagesOverview: [
        { width: 595, height: 842, rotation: 0 },
        { width: 595, height: 842, rotation: 0 },
      ],
      printContainer: document.getElementById("printContainer"),
      printResolution: 150,
    });
  });

  afterEach(() => {
    // Frees the module's active print service for the next test.
    service.destroy();
    document.body.innerHTML = "";
  });

  it("DR-31071 starts the print in the print window when the policy refuses inline scripts", async () => {
    const { printWindow, print, printDocumentLoaded } = await createPrintWindow({
      inlineScriptsAllowed: false,
    });
    vi.spyOn(window, "open").mockReturnValue(
      printWindow as unknown as typeof window
    );

    await service.performPrint();
    await printDocumentLoaded();

    // The pages are in the print window, and its print is started.
    expect(printWindow.document.querySelectorAll(".printedPage img")).toHaveLength(2);
    expect(print).toHaveBeenCalledTimes(1);
  });

  it("DR-31071 writes no inline script in the print window, so that the policy has nothing to refuse", async () => {
    const { printWindow, printDocumentLoaded } = await createPrintWindow({
      inlineScriptsAllowed: false,
    });
    vi.spyOn(window, "open").mockReturnValue(
      printWindow as unknown as typeof window
    );

    await service.performPrint();
    await printDocumentLoaded();

    expect(
      printWindow.document.querySelectorAll("script:not([src])")
    ).toHaveLength(0);
  });

  it("DR-31071 leaves the print window open after the print: the host application closes it", async () => {
    // Even where the policy still allows inline scripts, the library does not close the window itself.
    const { printWindow, print, close, printDocumentLoaded } = await createPrintWindow({
      inlineScriptsAllowed: true,
    });
    vi.spyOn(window, "open").mockReturnValue(
      printWindow as unknown as typeof window
    );

    await service.performPrint();
    await printDocumentLoaded();
    // The browser's native event, once the print dialog is done.
    printWindow.dispatchEvent(new printWindow.Event("afterprint"));

    expect(print).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });
});
