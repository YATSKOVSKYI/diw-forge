// Writing a PowerPoint deck that holds the figure, with no library to do it.
//
// A .pptx is a ZIP of XML parts. The only awkward one is the picture: a figure
// wants to stay vector so it can be enlarged on a projector or ungrouped and
// recoloured, and PowerPoint does support SVG — but only from Microsoft 365
// onwards, and older builds (and Keynote, and Google Slides) show a blank frame
// where they cannot read one.
//
// PowerPoint's own answer, which this follows, is to store **both**: the picture
// carries a PNG in `a:blip` and the SVG alongside it in an extension. Anything
// that understands the extension draws the vector; anything that does not draws
// the PNG and is none the wiser. That is what makes the deck open the same
// everywhere instead of opening differently depending on the reader's Office
// version.
//
// Everything is written with stored (uncompressed) ZIP entries. The XML parts
// are a few kilobytes and the images are already compressed, so deflating would
// buy almost nothing and cost a dependency.

/** English Metric Units — the unit PowerPoint measures everything in. */
const EMU_PER_IN = 914400;
const EMU_PER_PT = EMU_PER_IN / 72;

/** Standard slide sizes, in points. */
export const SLIDE_SIZES = {
  /** 13.333 × 7.5 in — the modern default, and what a projector expects. */
  widescreen: { w: 960, h: 540 },
  /** 10 × 7.5 in — the older 4:3 deck. */
  standard: { w: 720, h: 540 },
} as const;

export type SlideSize = keyof typeof SLIDE_SIZES | "figure";

export interface PptxFigure {
  /** The figure as SVG text. Drawn by anything that can read the extension. */
  svg: string;
  /** The same figure rasterised. Drawn by everything else. */
  png: Uint8Array;
  /** Figure size in points, which fixes the aspect ratio on the slide. */
  widthPt: number;
  heightPt: number;
  /** Shown in the file's properties and as the picture's name. */
  title: string;
  /** Slide to place it on. `figure` makes the slide exactly the figure's size,
   *  so nothing is scaled at all. */
  slide?: SlideSize;
  /** Fraction of the slide left as margin when the figure is fitted. */
  margin?: number;
}

// ───────────────────────────────── the deck ──────────────────────────────────

export function buildPptx(o: PptxFigure): Uint8Array {
  const slideKind = o.slide ?? "widescreen";
  const margin = o.margin ?? 0.04;
  const slide =
    slideKind === "figure"
      ? { w: o.widthPt, h: o.heightPt }
      : SLIDE_SIZES[slideKind];

  // Fit the figure inside the slide, keeping its aspect ratio, and centre it.
  const avail = {
    w: slide.w * (slideKind === "figure" ? 1 : 1 - 2 * margin),
    h: slide.h * (slideKind === "figure" ? 1 : 1 - 2 * margin),
  };
  const k = Math.min(avail.w / o.widthPt, avail.h / o.heightPt);
  const w = o.widthPt * k;
  const h = o.heightPt * k;
  const x = (slide.w - w) / 2;
  const y = (slide.h - h) / 2;

  const emu = (p: number) => Math.round(p * EMU_PER_PT);
  const enc = new TextEncoder();
  const files: ZipEntry[] = [];
  const add = (name: string, text: string) =>
    files.push({ name, data: enc.encode(text) });

  add("[Content_Types].xml", CONTENT_TYPES);
  add("_rels/.rels", ROOT_RELS);
  add("docProps/core.xml", coreXml(o.title));
  add("docProps/app.xml", APP_XML);
  add("ppt/presentation.xml", presentationXml(emu(slide.w), emu(slide.h)));
  add("ppt/_rels/presentation.xml.rels", PRESENTATION_RELS);
  add("ppt/theme/theme1.xml", THEME);
  add("ppt/slideMasters/slideMaster1.xml", SLIDE_MASTER);
  add("ppt/slideMasters/_rels/slideMaster1.xml.rels", SLIDE_MASTER_RELS);
  add("ppt/slideLayouts/slideLayout1.xml", SLIDE_LAYOUT);
  add("ppt/slideLayouts/_rels/slideLayout1.xml.rels", SLIDE_LAYOUT_RELS);
  add(
    "ppt/slides/slide1.xml",
    slideXml(o.title, emu(x), emu(y), emu(w), emu(h)),
  );
  add("ppt/slides/_rels/slide1.xml.rels", SLIDE_RELS);
  files.push({ name: "ppt/media/image1.png", data: o.png });
  files.push({ name: "ppt/media/image2.svg", data: enc.encode(o.svg) });

  return zipStore(files);
}

const xesc = (s: string) =>
  s.replace(/[<>&"']/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!,
  );

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";

const CONTENT_TYPES =
  HEAD +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Default Extension="png" ContentType="image/png"/>' +
  '<Default Extension="svg" ContentType="image/svg+xml"/>' +
  '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
  '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
  '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
  '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
  '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
  '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
  '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
  "</Types>";

const ROOT_RELS =
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="rId1" Type="${R_NS}/officeDocument" Target="ppt/presentation.xml"/>` +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
  `<Relationship Id="rId3" Type="${R_NS}/extended-properties" Target="docProps/app.xml"/>` +
  "</Relationships>";

function coreXml(title: string): string {
  // No timestamp: the same figure exported twice should give the same bytes,
  // which is what makes a figure reproducible from the files it describes.
  return (
    HEAD +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${xesc(title)}</dc:title><dc:creator>DIW Forge</dc:creator>` +
    "<cp:lastModifiedBy>DIW Forge</cp:lastModifiedBy></cp:coreProperties>"
  );
}

const APP_XML =
  HEAD +
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ' +
  'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
  "<Slides>1</Slides><Notes>0</Notes><HiddenSlides>0</HiddenSlides>" +
  "<ScaleCrop>false</ScaleCrop><LinksUpToDate>false</LinksUpToDate>" +
  "<SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged>" +
  "<Application>DIW Forge</Application><AppVersion>16.0000</AppVersion>" +
  "</Properties>";

function presentationXml(cx: number, cy: number): string {
  return (
    HEAD +
    `<p:presentation xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}" saveSubsetFonts="1">` +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>' +
    `<p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="${cy}" cy="${cx}"/>` +
    "</p:presentation>"
  );
}

const PRESENTATION_RELS =
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="rId1" Type="${R_NS}/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
  `<Relationship Id="rId2" Type="${R_NS}/slide" Target="slides/slide1.xml"/>` +
  `<Relationship Id="rId3" Type="${R_NS}/theme" Target="theme/theme1.xml"/>` +
  "</Relationships>";

/** Empty placeholder tree shared by the master and the layout. */
const EMPTY_TREE =
  "<p:spTree>" +
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  "<p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/>" +
  '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
  "</p:spTree>";

const CLR_MAP =
  '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" ' +
  'accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';

const SLIDE_MASTER =
  HEAD +
  `<p:sldMaster xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}">` +
  "<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val=\"FFFFFF\"/></a:solidFill>" +
  "<a:effectLst/></p:bgPr></p:bg>" +
  EMPTY_TREE +
  "</p:cSld>" +
  CLR_MAP +
  '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
  "</p:sldMaster>";

const SLIDE_MASTER_RELS =
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="rId1" Type="${R_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
  `<Relationship Id="rId2" Type="${R_NS}/theme" Target="../theme/theme1.xml"/>` +
  "</Relationships>";

const SLIDE_LAYOUT =
  HEAD +
  `<p:sldLayout xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}" type="blank" preserve="1">` +
  `<p:cSld name="Blank">${EMPTY_TREE}</p:cSld>` +
  "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>" +
  "</p:sldLayout>";

const SLIDE_LAYOUT_RELS =
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="rId1" Type="${R_NS}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
  "</Relationships>";

const SLIDE_RELS =
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="rId1" Type="${R_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
  `<Relationship Id="rId2" Type="${R_NS}/image" Target="../media/image1.png"/>` +
  `<Relationship Id="rId3" Type="${R_NS}/image" Target="../media/image2.svg"/>` +
  "</Relationships>";

/** The picture: PNG in the blip, SVG in the extension PowerPoint reads. */
function slideXml(name: string, x: number, y: number, cx: number, cy: number): string {
  return (
    HEAD +
    `<p:sld xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}">` +
    "<p:cSld><p:spTree>" +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
    '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    "<p:pic>" +
    `<p:nvPicPr><p:cNvPr id="2" name="${xesc(name)}" descr="${xesc(name)}"/>` +
    '<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>' +
    "<p:blipFill>" +
    '<a:blip r:embed="rId2"><a:extLst>' +
    '<a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}">' +
    '<asvg:svgBlip xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" r:embed="rId3"/>' +
    "</a:ext></a:extLst></a:blip>" +
    "<a:stretch><a:fillRect/></a:stretch>" +
    "</p:blipFill>" +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    "</p:pic>" +
    "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"
  );
}

/** A theme is mandatory; this is the smallest complete one. */
const THEME = (() => {
  const clr = (n: string, v: string) => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
  const font = (n: string) =>
    `<a:${n}><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:${n}>`;
  const fill =
    '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const line =
    '<a:ln w="9525" cap="flat" cmpd="sng" algn="ctr">' +
    '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>';
  return (
    HEAD +
    `<a:theme xmlns:a="${A_NS}" name="DIW Forge">` +
    "<a:themeElements>" +
    '<a:clrScheme name="Office">' +
    '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>' +
    '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
    clr("dk2", "44546A") +
    clr("lt2", "E7E6E6") +
    clr("accent1", "4472C4") +
    clr("accent2", "ED7D31") +
    clr("accent3", "A5A5A5") +
    clr("accent4", "FFC000") +
    clr("accent5", "5B9BD5") +
    clr("accent6", "70AD47") +
    clr("hlink", "0563C1") +
    clr("folHlink", "954F72") +
    "</a:clrScheme>" +
    '<a:fontScheme name="Office">' +
    font("majorFont") +
    font("minorFont") +
    "</a:fontScheme>" +
    '<a:fmtScheme name="Office">' +
    `<a:fillStyleLst>${fill}${fill}${fill}</a:fillStyleLst>` +
    `<a:lnStyleLst>${line}${line}${line}</a:lnStyleLst>` +
    "<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle>" +
    "<a:effectStyle><a:effectLst/></a:effectStyle>" +
    "<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>" +
    `<a:bgFillStyleLst>${fill}${fill}${fill}</a:bgFillStyleLst>` +
    "</a:fmtScheme>" +
    "</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>"
  );
})();

// ─────────────────────────────────── ZIP ─────────────────────────────────────

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * A ZIP with every entry stored rather than deflated.
 *
 * Valid by the specification and accepted by Office; the parts that would gain
 * from compression are the XML ones, and they come to a few kilobytes against
 * images that are already compressed.
 */
function zipStore(files: ZipEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const n = f.data.length;

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0, true); // flags
    lv.setUint16(8, 0, true); // stored
    lv.setUint16(10, 0, true); // time
    lv.setUint16(12, 0x21, true); // date: 1980-01-01, so exports are reproducible
    lv.setUint32(14, crc, true);
    lv.setUint32(18, n, true);
    lv.setUint32(22, n, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    locals.push(local, f.data);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, n, true);
    cv.setUint32(24, n, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);

    offset += local.length + n;
  }

  const centralSize = centrals.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total =
    locals.reduce((s, p) => s + p.length, 0) + centralSize + end.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of [...locals, ...centrals, end]) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
