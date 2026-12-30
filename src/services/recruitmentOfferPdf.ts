import path from "path";
import PDFDocument from "pdfkit";
import * as fs from "fs";
export interface OfferPdfData {
  company: string;
  candidate: string;
  email: string;
  job: string;
  department?: string;
  location?: string;
  version: number;
  status: string;
  currency: string;
  compensation: number;
  joiningDate: any;
  expiresAt: any;
  terms: string;
  benefits?: string;
  probation?: string;
  noticeTerms?: string;
}
export function createOfferPdf(data: OfferPdfData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 52,
      bufferPages: true,
      info: { Title: `Employment offer - ${data.job}`, Author: data.company },
    });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    const asset = (name: string) =>
      [
        path.resolve(__dirname, "../assets/fonts", name),
        path.resolve(__dirname, "../../src/assets/fonts", name),
      ].find((p) => fs.existsSync(p));
    const override = process.env.ATS_PDF_FONT_PATH;
    const font =
      override && fs.existsSync(override) ? override : asset("DejaVuSans.ttf");
    const bold = !override && asset("DejaVuSans-Bold.ttf");
    if (font) {
      doc.registerFont("ATSRegular", font);
      doc.font("ATSRegular");
    } else doc.font("Helvetica");
    if (bold) doc.registerFont("ATSBold", bold);
    doc.fillColor("#6d3df5").fontSize(10).text(data.company.toUpperCase());
    doc.moveDown(1.5);
    doc
      .font(bold ? "ATSBold" : font ? "ATSRegular" : "Helvetica-Bold")
      .fillColor("#211a32")
      .fontSize(26)
      .text("Employment offer");
    doc.font(font ? "ATSRegular" : "Helvetica");
    doc.moveDown(0.4);
    doc
      .fontSize(10)
      .fillColor("#81778f")
      .text(`Version ${data.version}  |  ${data.status}`);
    doc.moveDown(1.7);
    const line = (caption: string, value: any) => {
      doc.fontSize(9).fillColor("#81778f").text(caption.toUpperCase());
      doc
        .fontSize(12)
        .fillColor("#211a32")
        .text(String(value || "-"));
      doc.moveDown(0.9);
    };
    line("Prepared for", data.candidate);
    line("Email", data.email);
    line("Position", data.job);
    if (data.department || data.location)
      line(
        "Department / location",
        [data.department, data.location].filter(Boolean).join(" / "),
      );
    line(
      "Annual compensation",
      `${data.currency} ${Number(data.compensation).toLocaleString("en-IN")}`,
    );
    line("Joining date", new Date(data.joiningDate).toISOString().slice(0, 10));
    line(
      "Offer valid until",
      new Date(data.expiresAt).toISOString().slice(0, 10),
    );
    for (const [title, value] of [
      ["Offer terms", data.terms],
      ["Benefits", data.benefits],
      ["Probation", data.probation],
      ["Notice terms", data.noticeTerms],
    ])
      if (value) {
        if (doc.y > 680) doc.addPage();
        doc.moveDown(0.6);
        doc.fillColor("#6d3df5").fontSize(12).text(title!);
        doc.moveDown(0.5);
        doc.fillColor("#352940").fontSize(10).text(value!, { lineGap: 4 });
        doc.moveDown(0.6);
      }
    const range = doc.bufferedPageRange();
    for (let n = range.start; n < range.start + range.count; n++) {
      doc.switchToPage(n);
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc
        .fillColor("#94869e")
        .fontSize(8)
        .text(
          `${data.status === "DRAFT" ? "DRAFT - for internal review  |  " : ""}${data.company}  |  Page ${n + 1} of ${range.count}`,
          52,
          doc.page.height - 36,
          { lineBreak: false, width: 490 },
        );
      doc.page.margins.bottom = bottom;
    }
    doc.end();
  });
}
