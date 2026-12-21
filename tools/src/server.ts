import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { chartToSvg } from "./chart.ts";
import { loadConfig, type ToolsConfig } from "./config.ts";
import { describeImage } from "./describe.ts";
import { guard } from "./errors.ts";
import { listSessionFiles } from "./files.ts";
import { resolveOutput, writeOutput } from "./paths.ts";
import { createPdf } from "./pdf/createPdf.ts";
import { renderSvgToPng } from "./svg.ts";
import { DEFAULT_MAX_LINES, MAX_LINES_CAP, MAX_OUTPUT_BYTES, readText } from "./text.ts";
import { transformImage } from "./transform.ts";

const PATH_NOTE = "Paths are relative to the workspace, e.g. sessions/<sessionId>/inputs/photo.png.";
const OUTPUT_NOTE = "output_path must be sessions/<sessionId>/outputs/<filename>; existing files are never overwritten (a -1, -2 suffix is added).";

async function savePng(cfg: ToolsConfig, outputPath: string, png: Buffer): Promise<string> {
  const target = await resolveOutput(cfg, outputPath, [".png"]);
  return writeOutput(target, png);
}

export function buildServer(cfg: ToolsConfig): McpServer {
  const server = new McpServer({ name: "ia-tools", version: "1.0.0" });

  server.registerTool(
    "describe_image",
    {
      description: `Look at an image (PNG, JPEG, GIF, WebP, HEIC; up to 60 megapixels) with the local vision model and answer a question about it. ${PATH_NOTE}`,
      inputSchema: { path: z.string(), question: z.string().max(4000).optional() },
    },
    ({ path, question }) => guard("describe_image", () => describeImage(cfg, path, question)),
  );

  server.registerTool(
    "create_pdf",
    {
      description: `Render markdown (headings, bold, code, lists, tables, fenced code, images from the session, rules) to a PDF (max 500 pages). Embed PNG or JPEG images with ![alt](inputs/name.png): at most 100 per document, 20 MB each, PNGs up to 12 megapixels. ${OUTPUT_NOTE}`,
      inputSchema: {
        markdown: z.string(),
        output_path: z.string(),
        title: z.string().max(300).optional(),
        page_size: z.enum(["letter", "a4"]).optional(),
      },
    },
    ({ markdown, output_path, title, page_size }) =>
      guard("create_pdf", async () => {
        const result = await createPdf(cfg, markdown, output_path, { title, pageSize: page_size });
        const warn = result.warnings.length ? `\nWarnings:\n- ${result.warnings.join("\n- ")}` : "";
        return `Created ${result.path} (${result.pages} page${result.pages === 1 ? "" : "s"})${warn}`;
      }),
  );

  server.registerTool(
    "render_svg",
    {
      description: `Render SVG markup (max 2 MB) to a PNG. Scripts, event handlers and external references are removed and DTD entity declarations are refused; embed raster images as data:image/png, jpeg or gif URLs. ${OUTPUT_NOTE}`,
      inputSchema: { svg: z.string(), output_path: z.string(), width: z.number().int().positive().optional() },
    },
    ({ svg, output_path, width }) =>
      guard("render_svg", async () => `Created ${await savePng(cfg, output_path, renderSvgToPng(svg, width))}`),
  );

  server.registerTool(
    "render_chart",
    {
      description: `Draw a bar, line or pie chart as a PNG. Every series needs one value per label; pie takes one series. ${OUTPUT_NOTE}`,
      inputSchema: {
        spec: z.object({
          type: z.enum(["bar", "line", "pie"]),
          title: z.string().max(200).optional(),
          labels: z.array(z.string().max(200)),
          series: z.array(z.object({ name: z.string().max(200), values: z.array(z.number()) })),
          width: z.number().int().min(200).max(4000).optional(),
          height: z.number().int().min(150).max(3000).optional(),
          y_label: z.string().max(200).optional(),
        }),
        output_path: z.string(),
      },
    },
    ({ spec, output_path }) =>
      guard("render_chart", async () => {
        const target = await resolveOutput(cfg, output_path, [".png"]);
        return `Created ${await writeOutput(target, renderSvgToPng(chartToSvg(spec)))}`;
      }),
  );

  server.registerTool(
    "image_transform",
    {
      description: `Crop, rotate (clockwise), resize and/or convert an image (input PNG, JPEG, GIF, WebP, HEIC; up to 60 megapixels) to PNG or JPEG. Applied in order crop → rotate → resize. ${PATH_NOTE} ${OUTPUT_NOTE}`,
      inputSchema: {
        input_path: z.string(),
        output_path: z.string(),
        resize: z
          .object({
            width: z.number().int().positive().optional(),
            height: z.number().int().positive().optional(),
            fit: z.enum(["contain", "cover", "fill"]).default("contain"),
          })
          .optional(),
        crop: z
          .object({ x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().positive(), height: z.number().int().positive() })
          .optional(),
        rotate: z.union([z.literal(90), z.literal(180), z.literal(270)]).optional(),
        format: z.enum(["png", "jpeg"]).optional(),
        quality: z.number().int().min(1).max(100).optional(),
      },
    },
    ({ input_path, output_path, ...opts }) =>
      guard("image_transform", async () => {
        const result = await transformImage(cfg, input_path, output_path, opts);
        return `Created ${result.path} (${result.width}x${result.height})`;
      }),
  );

  server.registerTool(
    "list_files",
    {
      description:
        "List the files in one session's inputs/ and outputs/ folders with sizes. session_dir is sessions/<sessionId> or the bare session id; the sessions/ folder and the workspace itself cannot be listed.",
      inputSchema: { session_dir: z.string() },
    },
    ({ session_dir }) => guard("list_files", () => listSessionFiles(cfg, session_dir)),
  );

  server.registerTool(
    "read_text",
    {
      description: `Read a text file (txt, md, csv, json, ...) or a DOCX, XLSX or PDF (including English OCR on scanned pages) from a session folder, a window of lines at a time (at most ${MAX_LINES_CAP} lines and about ${Math.round(MAX_OUTPUT_BYTES / 1000)} KB per call). When more is left, the answer ends with the start_line to use next. Images are refused (use describe_image). ${PATH_NOTE}`,
      inputSchema: {
        path: z.string(),
        start_line: z.number().int().min(1).optional(),
        max_lines: z.number().int().min(1).optional().describe(`default ${DEFAULT_MAX_LINES}, capped at ${MAX_LINES_CAP}`),
      },
    },
    ({ path, start_line, max_lines }) => guard("read_text", () => readText(cfg, path, { startLine: start_line, maxLines: max_lines })),
  );

  return server;
}

if (import.meta.main) {
  let cfg: ToolsConfig;
  try {
    cfg = loadConfig(process.env);
  } catch (err) {
    console.error(`ia-tools: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  await buildServer(cfg).connect(new StdioServerTransport());
}
