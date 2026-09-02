import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ApiError } from "../errors.js";

export const foxitGeneratedDocumentsResultSchema = z.object({
  generated: z.literal(true),
  productName: z.string(),
  documents: z.array(
    z.object({
      sourceDocumentId: z.string(),
      foxitDocumentId: z.string(),
      downloadUrl: z.string().url().optional(),
      size: z.number().int().nonnegative().optional()
    })
  )
});

/**
 * Writes a Foxit-generated PDF into the per-project document store and returns its
 * served URL. The file name is flattened and the resolved path is checked against the
 * store root, so a crafted name cannot escape the project directory.
 */
export async function storeGeneratedPdf({
  documentsRoot,
  projectId,
  fileName,
  base64FileString,
  baseUrl
}: {
  documentsRoot: string;
  projectId: string;
  fileName: string;
  base64FileString: string;
  baseUrl: string;
}): Promise<string> {
  const safeFileName = path.basename(fileName);
  const projectDir = path.join(documentsRoot, projectId);
  const outputPath = path.join(projectDir, safeFileName);
  const normalizedRoot = path.resolve(documentsRoot);
  const normalizedOutput = path.resolve(outputPath);

  if (!normalizedOutput.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new ApiError(400, "Document path is invalid.");
  }

  const pdfBytes = Buffer.from(base64FileString, "base64");

  if (pdfBytes.subarray(0, 5).toString("utf8") !== "%PDF-") {
    throw new ApiError(502, "Foxit response did not contain a valid PDF.");
  }

  await mkdir(projectDir, { recursive: true });
  await writeFile(outputPath, pdfBytes);

  return `${baseUrl}/documents/${encodeURIComponent(projectId)}/${encodeURIComponent(safeFileName)}`;
}

/**
 * Reads a previously generated PDF back out of the project document store, rejecting any
 * download URL that points outside it.
 */
export async function readPreparedPdf({
  documentsRoot,
  projectId,
  downloadUrl
}: {
  documentsRoot: string;
  projectId: string;
  downloadUrl: string;
}): Promise<Buffer> {
  const parsedUrl = new URL(downloadUrl);
  const prefix = `/documents/${projectId}/`;
  const documentPathIndex = parsedUrl.pathname.indexOf(prefix);

  if (documentPathIndex === -1) {
    throw new ApiError(400, "Document download URL is outside the project document store.");
  }

  const fileName = decodeURIComponent(parsedUrl.pathname.slice(documentPathIndex + prefix.length));
  const filePath = path.join(documentsRoot, projectId, fileName);
  const normalizedRoot = path.resolve(documentsRoot, projectId);
  const normalizedPath = path.resolve(filePath);

  if (!normalizedPath.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new ApiError(400, "Document path is invalid.");
  }

  return readFile(normalizedPath);
}
