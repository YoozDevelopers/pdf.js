import { PDFPrintServiceFactory } from "./pdf_print_service.js";

// DR-31071: the host application closes the print window after the window's
// native afterprint, and listens to it only once this service has reported
// the end of its own work. A print dialog that blocks the timers of the page
// must therefore never open before that report.

function createPrintWindow() {
  let loadListener: (() => void) | undefined;
  const printWindow = {
    document: { write: vi.fn(), close: vi.fn() },
    addEventListener: (type: string, listener: () => void) => {
      if (type === "load") {
        loadListener = listener;
      }
    },
    focus: vi.fn(),
    print: vi.fn(),
  };
  return { printWindow, fireLoad: () => loadListener?.() };
}

describe("PDFPrintService.performPrint, start of the print", () => {
  let service: ReturnType<typeof PDFPrintServiceFactory.createPrintService>;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <dialog id="printServiceDialog">
        <progress value="0" max="100"></progress>
        <span class="relative-progress"></span>
        <button id="printCancel"></button>
      </dialog>
      <div id="printContainer"></div>`;
    PDFPrintServiceFactory.initGlobals({
      overlayManager: {
        register: () => Promise.resolve(),
        closeIfActive: () => Promise.resolve(),
      },
    });
    service = PDFPrintServiceFactory.createPrintService({
      pdfDocument: { getOptionalContentConfig: () => Promise.resolve(null) },
      pagesOverview: [{ width: 595, height: 842, rotation: 0 }],
      printContainer: document.getElementById("printContainer"),
      printResolution: 150,
    });
  });

  afterEach(() => {
    service.destroy();
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("DR-31071 waits for the end of performPrint when the print window is loaded before it", async () => {
    const { printWindow, fireLoad } = createPrintWindow();
    vi.spyOn(window, "open").mockReturnValue(
      printWindow as unknown as typeof window
    );
    const order: string[] = [];
    printWindow.print.mockImplementation(() => order.push("print started"));

    // As printPdfViewer chains it: the host application is told a few
    // microtasks after the resolution of performPrint.
    const hostTold = Promise.resolve()
      .then(() => service.performPrint())
      .catch(() => {})
      .then(() => order.push("host told"));
    // The pages are written, and loaded at once.
    await vi.advanceTimersByTimeAsync(0);
    fireLoad();
    expect(printWindow.print).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    await hostTold;

    expect(order).toEqual(["host told", "print started"]);
  });

  it("DR-31071 starts the print at the load of the print window when performPrint has ended", async () => {
    const { printWindow, fireLoad } = createPrintWindow();
    vi.spyOn(window, "open").mockReturnValue(
      printWindow as unknown as typeof window
    );

    const printed = service.performPrint();
    await vi.runAllTimersAsync();
    await printed;
    expect(printWindow.print).not.toHaveBeenCalled();

    fireLoad();

    expect(printWindow.focus).toHaveBeenCalledTimes(1);
    expect(printWindow.print).toHaveBeenCalledTimes(1);
  });
});
